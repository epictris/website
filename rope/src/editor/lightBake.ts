// "BAKE LIGHT" (docs/lighting-and-surfaces.md, "Baked emission"): the
// Decorations workspace's button that bakes the light the level's glowing
// decorations and models throw (src/formation/lightBake.ts, the job runner's
// "light" job), and records the bake in the level (`LevelTree.bakedLight`)
// when it lands.
//
// The button says where the level stands: baked, out of date (something the
// bake saw has moved or been grown again since), baking, or not ready (a rock
// or decoration still to generate or grow, which the bake would otherwise
// bake as it was). Working out the manifest reads the whole level (~15 ms on
// `ball`), so it is done once the editing pauses, not on every refresh.

import { lightBakeHash, lightBakeManifest, type LightBakeManifest } from "../formation/lightBake";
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

export class LightBakeButton {
  readonly el: HTMLButtonElement;
  private manifest: LightBakeManifest | null = null;
  private hash: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  // The bakes this tab asked for, by hash: only those are recorded on landing.
  private readonly asked = new Set<string>();

  constructor(private readonly host: LightBakeHost) {
    this.el = document.createElement("button");
    this.el.className = "ed-btn";
    this.el.addEventListener("click", () => this.bake());
    host.jobs.onChange(() => this.draw());
    host.jobs.onDone((job) => {
      if (job.kind !== "light" || !this.asked.delete(job.hash)) return;
      if (this.host.current()?.hash !== job.hash) this.host.record({ hash: job.hash });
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
        this.hash = lightBakeHash(this.manifest);
      } catch (e) {
        console.warn("[editor] the light bake's manifest:", e);
        this.manifest = null;
        this.hash = null;
      }
      this.draw();
    }, SETTLE_MS);
  }

  private bake(): void {
    const blocked = this.host.blocked();
    if (blocked || !this.manifest || !this.hash || this.timer) return;
    this.asked.add(this.hash);
    void this.host.jobs.askLight(this.manifest, this.host.label()).catch((e: Error) => {
      this.asked.delete(this.hash!);
      console.warn("[editor] Bake light:", e.message);
    });
    this.draw();
  }

  private draw(): void {
    const b = this.el;
    const job = this.hash ? this.host.jobs.latest(this.hash, "light") : null;
    const running = job && (job.state === "queued" || job.state === "running");
    const recorded = this.host.current()?.hash;
    const blocked = this.host.blocked();
    let text: string;
    let title: string;
    let enabled = false;
    let attention = false;
    if (running) {
      text = job.state === "queued" ? "Light bake queued" : `Baking light ${Math.round((job.progress ?? 0) * 100)}%`;
      title = `${job.step ?? ""} (the jobs panel can cancel it)`;
    } else if (!this.hash || this.timer) {
      text = recorded ? "Light baked" : "Bake light";
      title = "Working out what the bake would see...";
    } else if (recorded === this.hash) {
      text = "Light baked";
      title = "The level's baked light is up to date: nothing it saw has changed since. Untick \"baked light\" (Preview settings) to compare without it.";
    } else if (blocked) {
      text = "Bake light";
      title = `Not now: ${blocked}. The bake lights what is drawn, so it waits for it.`;
    } else {
      const behind = this.host.behind();
      text = recorded ? "Bake light (out of date)" : "Bake light";
      title =
        (recorded ? "Something the last bake saw has moved, been grown again or been added since. " : "") +
        "Bake the light the level's glowing decorations and models throw - on the rocks (a lightmap each, in its paint UV) and on everything that moves (a probe field) - in Cycles, on the GPU. Glow a waking light drives is left out: it lights through its light. For a quick look without a bake, tick \"glow lights\" (Preview settings)." +
        (behind ? ` Lit as drawn now: ${behind}.` : "");
      enabled = true;
      attention = !!recorded;
    }
    b.textContent = text;
    b.title = title;
    b.disabled = !enabled;
    b.classList.toggle("ed-attention", attention);
  }
}
