// The editor's model field: a button showing the model picked, its thumbnail
// and its name, that opens a grid of the library's models to pick from, each
// drawn as the game draws it (modelThumbs.ts).
//
// It replaces a text box with a <datalist> (the inspector's) and a <select>
// (the Decorations workspace's Model tool), both of which offered a list of
// names: a library of near-identical names - mine-rail-curve-bare,
// mine-rail-broken-bare - is one to look at, not to read. The grid filters as
// it is typed into, and the arrows and Enter pick from it without the mouse.
//
// The popover is the page's own and placed as the colour picker's is
// (colorPicker.ts): a child of the body, kept inside the viewport, following
// its button as the inspector scrolls and closing when the button goes.

import { isModelName } from "../render3d/models";
import { modelThumbnail } from "./modelThumbs";

export interface ModelPickerOptions {
  // The model shown: a name, "" for none, or null for several different.
  value: string | null;
  // The names to offer, asked each time the grid opens. `onChange` is called
  // if the list it answers with is replaced later (the dev server's arrives
  // after the pinned ones), so an open grid can redraw.
  names: (onChange: () => void) => string[];
  // Whether "none" is offered: the inspector's model may be cleared; the
  // placing tool's may not.
  allowNone: boolean;
  // Whether a name not in the list may be picked by typing it in full and
  // pressing Enter: a model named before it is exported here.
  allowTyped: boolean;
  onPick: (name: string) => void;
}

export interface ModelPicker {
  readonly el: HTMLButtonElement;
  // Set from outside (a model picked elsewhere): redraws the button.
  value: string | null;
}

// Only one grid is ever open; opening another closes the first.
let closeOpen: (() => void) | null = null;

const MARGIN = 8;
const GAP = 4;

export function modelPicker(opts: ModelPickerOptions): ModelPicker {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ed-model-pick";
  const thumb = document.createElement("span");
  thumb.className = "ed-model-thumb";
  const label = document.createElement("span");
  label.className = "ed-model-name";
  const caret = document.createElement("span");
  caret.className = "ed-model-caret";
  caret.textContent = "▾";
  caret.setAttribute("aria-hidden", "true");
  btn.append(thumb, label, caret);
  btn.setAttribute("aria-haspopup", "dialog");

  let value = opts.value;
  const paint = (): void => {
    label.textContent = value === null ? "mixed" : value || "none";
    label.classList.toggle("empty", !value);
    btn.setAttribute("aria-label", `Model: ${label.textContent}`);
    showThumb(thumb, value || "");
  };
  paint();

  let grid: Grid | null = null;
  const close = (): void => {
    if (!grid) return;
    grid.destroy();
    grid = null;
    btn.setAttribute("aria-expanded", "false");
    if (closeOpen === close) closeOpen = null;
  };
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    if (grid) {
      close();
      return;
    }
    closeOpen?.();
    grid = new Grid(btn, opts, value, (name) => {
      value = name;
      paint();
      close();
      opts.onPick(name);
      btn.focus();
    }, close);
    closeOpen = close;
    btn.setAttribute("aria-expanded", "true");
  });

  return {
    el: btn,
    get value() {
      return value;
    },
    set value(v: string | null) {
      if (v === value) return;
      value = v;
      paint();
    },
  };
}

// Fill `box` with the model's thumbnail once it is drawn, if `box` still
// stands for that model then (a button repainted meanwhile has moved on).
function showThumb(box: HTMLElement, name: string): void {
  box.dataset["model"] = name;
  box.replaceChildren();
  box.classList.remove("missing");
  if (!name || !isModelName(name)) {
    box.classList.toggle("missing", !!name);
    return;
  }
  box.classList.add("loading");
  void modelThumbnail(name).then((url) => {
    if (box.dataset["model"] !== name) return;
    box.classList.remove("loading");
    if (!url) {
      box.classList.add("missing");
      return;
    }
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.draggable = false;
    box.appendChild(img);
  });
}

class Grid {
  private readonly root = document.createElement("div");
  private readonly search = document.createElement("input");
  private readonly list = document.createElement("div");
  private readonly empty = document.createElement("div");
  private tiles: { name: string; el: HTMLButtonElement }[] = [];
  private active = -1;
  private frame = 0;
  // Thumbnails are drawn as their tiles come into view, not all on opening.
  private readonly seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const box = e.target as HTMLElement;
      this.seen.unobserve(box);
      showThumb(box, box.dataset["want"] ?? "");
    }
  }, { root: this.list, rootMargin: "120px" });

  private readonly onDown = (e: PointerEvent): void => {
    const t = e.target as Node;
    const own = this.anchor.closest("label") ?? this.anchor;
    if (!this.root.contains(t) && !own.contains(t)) this.close();
  };

  constructor(
    private readonly anchor: HTMLElement,
    private readonly opts: ModelPickerOptions,
    private readonly current: string | null,
    private readonly pick: (name: string) => void,
    private readonly close: () => void,
  ) {
    this.root.className = "ed-model-pop";
    this.root.setAttribute("role", "dialog");
    this.root.setAttribute("aria-label", "Pick a model");
    this.search.type = "search";
    this.search.className = "ed-text ed-model-search";
    this.search.placeholder = opts.allowTyped ? "Filter, or type a model's name" : "Filter";
    this.search.spellcheck = false;
    this.search.autocomplete = "off";
    this.list.className = "ed-model-grid";
    this.list.setAttribute("role", "listbox");
    this.empty.className = "ed-hint ed-model-empty";
    this.root.append(this.search, this.list, this.empty);

    this.search.addEventListener("input", () => this.fill());
    this.search.addEventListener("keydown", (e) => this.key(e));
    // The grid's own keys, while a tile has the focus rather than the search.
    this.list.addEventListener("keydown", (e) => this.key(e));

    this.fill();
    document.body.appendChild(this.root);
    window.addEventListener("pointerdown", this.onDown, true);
    const follow = (): void => {
      if (!this.anchor.isConnected) {
        this.close();
        return;
      }
      this.place();
      this.frame = requestAnimationFrame(follow);
    };
    follow();
    this.search.focus();
    this.tiles[this.active]?.el.scrollIntoView({ block: "nearest" });
  }

  destroy(): void {
    cancelAnimationFrame(this.frame);
    this.seen.disconnect();
    window.removeEventListener("pointerdown", this.onDown, true);
    this.root.remove();
  }

  private query(): string {
    return this.search.value.trim().toLowerCase();
  }

  // The tiles for what the search says: every word of it in the name, in any
  // order ("curve bare" finds mine-rail-curve-bare).
  private fill(): void {
    const q = this.query();
    const words = q.split(/[\s-]+/).filter(Boolean);
    const all = this.opts.names(() => {
      if (this.root.isConnected) this.fill();
    });
    const names = all.filter((n) => words.every((w) => n.includes(w)));
    const shown: string[] = [];
    if (this.opts.allowNone && !q) shown.push("");
    shown.push(...names);
    // A whole name typed that the library does not hold: offered as itself.
    const typed = q.replace(/\s+/g, "-");
    if (this.opts.allowTyped && typed && isModelName(typed) && !all.includes(typed)) shown.push(typed);

    this.seen.disconnect();
    this.list.replaceChildren();
    this.tiles = shown.map((name) => {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "ed-model-tile";
      tile.setAttribute("role", "option");
      tile.tabIndex = -1;
      tile.title = name || "No model: nothing is drawn";
      const box = document.createElement("span");
      box.className = "ed-model-thumb";
      const cap = document.createElement("span");
      cap.className = "ed-model-name";
      if (!name) {
        box.classList.add("none");
        cap.textContent = "none";
        cap.classList.add("empty");
      } else if (!all.includes(name)) {
        box.classList.add("missing");
        cap.textContent = name;
        tile.title = `${name}: not exported here or published - picked by name`;
      } else {
        box.dataset["want"] = name;
        box.classList.add("loading");
        this.seen.observe(box);
        cap.textContent = name;
      }
      tile.append(box, cap);
      if (name === this.current) tile.classList.add("current");
      tile.setAttribute("aria-selected", String(name === this.current));
      tile.addEventListener("click", () => this.pick(name));
      tile.addEventListener("pointermove", () => this.activate(this.tiles.findIndex((t) => t.el === tile), false));
      this.list.appendChild(tile);
      return { name, el: tile };
    });
    // The current model while nothing is typed; the first match once it is.
    const at = q ? 0 : this.tiles.findIndex((t) => t.name === this.current);
    this.activate(this.tiles.length ? Math.max(0, at) : -1, true);
    this.empty.textContent = all.length
      ? `No model matches "${this.search.value.trim()}".`
      : "No models yet: model one in assets-src/models/<model>.blend and run `just model <model>`.";
    this.empty.hidden = this.tiles.length > 0;
    this.list.hidden = this.tiles.length === 0;
  }

  private activate(i: number, scroll: boolean): void {
    this.tiles[this.active]?.el.classList.remove("active");
    this.active = i;
    const t = this.tiles[i];
    if (!t) return;
    t.el.classList.add("active");
    if (scroll) t.el.scrollIntoView({ block: "nearest" });
  }

  // How many tiles a row holds, as the grid is laid out now.
  private columns(): number {
    const tops = this.tiles.map((t) => t.el.offsetTop);
    const first = tops[0];
    const n = tops.findIndex((top) => top !== first);
    return n < 0 ? Math.max(1, tops.length) : n;
  }

  private key(e: KeyboardEvent): void {
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: this.columns(),
      ArrowUp: -this.columns(),
    };
    if (e.key in step) {
      // Left and right belong to the search's caret while there is text in it.
      if (e.target === this.search && this.search.value && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
      e.preventDefault();
      if (!this.tiles.length) return;
      const next = Math.min(this.tiles.length - 1, Math.max(0, this.active + step[e.key]!));
      this.activate(next, true);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const t = this.tiles[this.active];
      if (t) this.pick(t.name);
      return;
    }
    if (e.key === "Escape") {
      // Ours, not the editor's: Escape also clears the selection.
      e.preventDefault();
      e.stopPropagation();
      if (this.search.value) {
        this.search.value = "";
        this.fill();
      } else {
        this.close();
        this.anchor.focus();
      }
      return;
    }
    // Every other key stays in the picker: the editor's shortcuts (G, Delete,
    // the workspace digits) must not act on the scene while a name is typed.
    e.stopPropagation();
  }

  // Under the button, left edges aligned, and flipped above it when there is
  // no room below; then held inside the viewport. The grid scrolls within
  // whatever height is left.
  private place(): void {
    const a = this.anchor.getBoundingClientRect();
    const below = window.innerHeight - MARGIN - (a.bottom + GAP);
    const above = a.top - GAP - MARGIN;
    const room = Math.max(below, above);
    this.root.style.maxHeight = `${Math.max(160, room)}px`;
    const w = this.root.offsetWidth;
    const h = this.root.offsetHeight;
    let left = a.left;
    let top = h <= below || below >= above ? a.bottom + GAP : a.top - GAP - h;
    left = Math.max(MARGIN, Math.min(left, window.innerWidth - MARGIN - w));
    top = Math.max(MARGIN, Math.min(top, window.innerHeight - MARGIN - h));
    this.root.style.left = `${left}px`;
    this.root.style.top = `${top}px`;
  }
}
