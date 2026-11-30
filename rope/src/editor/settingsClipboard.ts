// Copying one decoration's parameters onto another (docs/formations.md,
// "Decorations"): Copy parameters on a fern's panel, then Paste parameters on
// another fern's, and the second grows as the first does wherever it stands.
//
// What is copied is the decoration's settings (its add-on's fields, as
// `DecorationObjectData.settings` keeps them: only what differs from the
// defaults) and its kind; never its seed, its place, its turn or size, or a
// painted one's strokes, so a pasted fern is a sibling of the copied one,
// not a copy of it. That is what the add-ons' own Copy to Selected did.
//
// Kept in localStorage, so a copy made in one editor tab pastes in another,
// and written to the system clipboard as JSON too, for pasting into a note.

import type { DecorationKind, DecorationSettings } from "../level/levelFormat";

export interface CopiedSettings {
  kind: DecorationKind;
  // A label for what it was copied from ("Fern fern-1kc5h").
  from: string;
  settings: DecorationSettings;
}

const KEY = "rope.editor.decorationSettings";

export function copySettings(c: CopiedSettings): void {
  const text = JSON.stringify(c);
  try {
    localStorage.setItem(KEY, text);
  } catch {
    // Storage refused (private mode): the system clipboard still has it.
  }
  void navigator.clipboard?.writeText(text).catch(() => {});
}

export function copiedSettings(): CopiedSettings | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as Partial<CopiedSettings>;
    if (typeof c.kind !== "string" || typeof c.from !== "string" || typeof c.settings !== "object" || c.settings === null) return null;
    return c as CopiedSettings;
  } catch {
    return null;
  }
}
