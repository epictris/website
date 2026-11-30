// "BAKE LIGHT" (docs/lighting-and-surfaces.md, "Baked emission"): the
// Decorations workspace's button that bakes the light the level's glowing
// decorations and models throw (src/formation/lightBake.ts, the job runner's
// "light" job), and records the bake in the level (`LevelTree.bakedLight`)
// when it lands.
//
// Beside it, the bake's QUALITY (`LIGHT_BAKE_QUALITIES`): Draft to iterate
// with, Final to keep, Preview between. Remembered per browser: how the
// author is working, not anything about the level.
//
// The button says where the level stands: baked (at which quality), out of
// date (something the bake saw has moved or been grown again since), baked
// at another quality than the one chosen, baking, or not now (a prefab is
// open, or rocks or decorations are building). Working out the manifest reads
// the whole level (~15 ms on `ball`), so it is done once the editing pauses,
// not on every refresh.

import {
  isLightBakeQuality,
  LIGHT_BAKE_QUALITIES,
  LIGHT_BAKE_QUALITY_LABELS,
  lightBakeHash,
  lightBakeManifest,
  type LightBakeManifest,
  type LightBakeQuality,
} from "../formation/lightBake";
import type { BakedLightRef, LevelSource } from "../level/levelFormat";
import type { FormationJobs } from "./formationJobs";

export interface LightBakeHost {
  jobs: FormationJobs;
  // The level as its file would hold it (pixels).
  level: () => LevelSource;
  // What the level records of its bake now, and recording a new one.
  current: () => BakedLightRef | undefined;
  record: (ref: BakedLightRef) => void;
  // Why the level cannot be baked now (a prefab is open, or rocks or
  // decorations are building, so what is drawn is about to change), or null.
  blocked: () => string | null;
  // What is drawn as it was rather than as it is asked for now (rocks to
  // generate, decorations to grow), or null: the bake lights what is drawn,
  // so it is said, not waited for - a decoration with no room to grow would
  // otherwise hold the bake back for ever.
  behind: () => string | null;
  label: () => string;
}

const SETTLE_MS = 400;
const QUALITY_KEY = "rope.editor.lightQuality";

function readQuality(): LightBakeQuality {
  try {
    const q = localStorage.getItem(QUALITY_KEY);
    return isLightBakeQuality(q) ? q : "draft";
  } catch {
    return "draft";
  }
}

export class LightBakeButton {
  // The quality picker and the button, side by side.
  readonly el: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly picker: HTMLSelectElement;
  private quality = readQuality();
  private manifest: LightBakeManifest | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  // The bakes this tab asked for, by hash, with their quality: only those
  // are recorded on landing.
  private readonly asked = new Map<string, LightBakeQuality>();

  constructor(private readonly host: LightBakeHost) {
    this.el = document.createElement("span");
    this.el.className = "ed-inline ed-light-bake";
    this.picker = document.createElement("select");
    this.picker.className = "ed-select";
    for (const q of Object.keys(LIGHT_BAKE_QUALITIES) as LightBakeQuality[]) {
      const o = document.createElement("option");
      const s = LIGHT_BAKE_QUALITIES[q];
      o.value = q;
      o.textContent = LIGHT_BAKE_QUALITY_LABELS[q];
      o.title = `${s.samples} samples, lightmaps at ${s.mapScale === 1 ? "full size" : `1/${s.mapScale} size`}, probes ${s.fieldSpacing} m apart`;
      this.picker.appendChild(o);
    }
    this.picker.value = this.quality;
    this.picker.title =
      "How the next light bake is made: Draft is quick to iterate with (fewer samples, smaller maps, light may bleed across the rocks' seams), Final is the finished look, Preview is between. A level keeps the one it was baked at.";
    this.picker.addEventListener("change", () => {
      if (!isLightBakeQuality(this.picker.value)) return;
      this.quality = this.picker.value;
      try {
        localStorage.setItem(QUALITY_KEY, this.quality);
      } catch {
        // Unwritable storage: remembered for this session only.
      }
      this.draw();
    });
    this.button = document.createElement("button");
    this.button.className = "ed-btn";
    this.button.addEventListener("click", () => this.bake());
    this.el.append(this.picker, this.button);
    host.jobs.onChange(() => this.draw());
    host.jobs.onDone((job) => {
      if (job.kind !== "light") return;
      const quality = this.asked.get(job.hash);
      if (!quality) return;
      this.asked.delete(job.hash);
      if (this.host.current()?.hash !== job.hash) this.host.record({ hash: job.hash, quality });
      this.draw();
    });
    // A failure is the jobs panel's to show, with its log.
    host.jobs.onFailed((job) => {
      if (job.kind === "light") this.asked.delete(job.hash);
    });
    this.draw();
  }

  // The level changed: work out its manifest again once editing pauses.
  refresh(): void {
    this.draw();
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.manifest = lightBakeManifest(this.host.level());
      } catch (e) {
        console.warn("[editor] the light bake's manifest:", e);
        this.manifest = null;
      }
      this.draw();
    }, SETTLE_MS);
  }

  private bake(): void {
    const blocked = this.host.blocked();
    if (blocked || !this.manifest || this.timer) return;
    const quality = this.quality;
    const hash = lightBakeHash(this.manifest, quality);
    this.asked.set(hash, quality);
    void this.host.jobs.askLight(this.manifest, quality, this.host.label()).catch((e: Error) => {
      this.asked.delete(hash);
      console.warn("[editor] Bake light:", e.message);
    });
    this.draw();
  }

  private draw(): void {
    const b = this.button;
    const wanted = this.manifest ? lightBakeHash(this.manifest, this.quality) : null;
    const job = wanted ? this.host.jobs.latest(wanted, "light") : null;
    const running = job && (job.state === "queued" || job.state === "running");
    const recorded = this.host.current();
    const recordedQuality = isLightBakeQuality(recorded?.quality) ? recorded.quality : null;
    // The recorded bake is of the level as it is now, at its own quality.
    const upToDate = !!this.manifest && !!recorded && !!recordedQuality && lightBakeHash(this.manifest, recordedQuality) === recorded.hash;
    const label = (q: LightBakeQuality): string => LIGHT_BAKE_QUALITY_LABELS[q];
    const blocked = this.host.blocked();
    let text: string;
    let title: string;
    let enabled = false;
    let attention = false;
    if (running) {
      text = job.state === "queued" ? "Light bake queued" : `Baking light ${Math.round((job.progress ?? 0) * 100)}%`;
      title = `${label(this.quality)}: ${job.step ?? ""} (the jobs panel can cancel it)`;
    } else if (!this.manifest || this.timer) {
      text = recorded ? "Light baked" : "Bake light";
      title = "Working out what the bake would see...";
    } else if (recorded?.hash === wanted) {
      text = `Light baked (${label(this.quality)})`;
      title = `The level's light is baked at ${label(this.quality)} and up to date: nothing it saw has changed since. Untick "baked light" (Preview settings) to compare without it.`;
    } else if (blocked) {
      text = "Bake light";
      title = `Not now: ${blocked}. The bake lights what is drawn, so it waits for it.`;
    } else {
      const behind = this.host.behind();
      if (upToDate) {
        text = `Bake light (${label(this.quality)})`;
        title = `The level's light is baked at ${label(recordedQuality!)} and up to date; this bakes it again at ${label(this.quality)}. `;
      } else {
        text = recorded ? "Bake light (out of date)" : "Bake light";
        title = recorded ? "Something the last bake saw has moved, been grown again or been added since. " : "";
        attention = !!recorded;
      }
      title +=
        `Bake the light the level's glowing decorations and models and its baked point lights (the Decorations workspace's Point light) throw, at ${label(this.quality)} - on the rocks (a lightmap each, in its paint UV, only where the light reaches) and on everything that moves (a probe field) - in Cycles, on the GPU. Glow a waking light drives is left out: it lights through its light. Baked lights are previewed live until a bake carries them; for a quick look at the glow without a bake, tick "glow lights" (Preview settings).` +
        (behind ? ` Lit as drawn now: ${behind}.` : "");
      enabled = true;
    }
    b.textContent = text;
    b.title = title;
    b.disabled = !enabled;
    b.classList.toggle("ed-attention", attention);
  }
}
