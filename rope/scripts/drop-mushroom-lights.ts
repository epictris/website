// Take the waking lights out of the bouncy mushrooms (2026-11-29,
// docs/bouncy-mushrooms.md): a mushroom glows by its own emission, always,
// and lights what is around it through the level's light bake
// (docs/lighting-and-surfaces.md "Baked emission"). Its light is the editor's
// "glow lights" preview now, never part of the level.
//
//   bun run scripts/drop-mushroom-lights.ts            what it would take out
//   bun run scripts/drop-mushroom-lights.ts --write    and take it out
//
// A light goes when it is a WAKING light (`wake` set) directly in a body that
// holds a bouncy mushroom: what the editor's Mushroom tool put there
// (`mushroomBody`). Any other lamp in such a body stays, and is listed.
//
// Every level and prefab file is read and written as the editor writes them.
// CLOSE EVERY EDITOR TAB FIRST: an open tab autosaves its own copy of a level
// over this one 750 ms after any edit.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { mushroomParameters } from "../src/level/mushroom";
import { BODY_TYPES, type LevelNode } from "../src/level/nodes";

const ROOT = join(import.meta.dirname, "..");
const write = process.argv.includes("--write");
const files = ["levels", "prefabs"].flatMap((dir) =>
  readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".json")).map((f) => join(ROOT, dir, f)),
);

type Node = LevelNode & { children?: Node[]; wake?: number; model?: string; mushroom?: object; root?: Node };
let dropped = 0;
for (const file of files) {
  const doc = JSON.parse(readFileSync(file, "utf8")) as { nodes?: Node[]; root?: Node };
  let changed = false;
  const visit = (n: Node): void => {
    const kids = n.children ?? [];
    const bouncy = BODY_TYPES.has(n.type) && kids.some((c) => c.type === "Model3D" && !!mushroomParameters(c.model ?? "", c.mushroom as never));
    if (bouncy) {
      const keep = kids.filter((c) => {
        if (c.type !== "Light3D") return true;
        if (c.wake === undefined) {
          console.log(`  kept    ${relative(ROOT, file)}  ${n.name} (${n.id}): lamp ${c.name} (${c.id}) does not wake`);
          return true;
        }
        console.log(`  ${write ? "dropped" : "drop   "} ${relative(ROOT, file)}  ${n.name} (${n.id}): ${c.name} (${c.id})`);
        dropped++;
        return false;
      });
      if (keep.length !== kids.length) {
        n.children = keep;
        changed = true;
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  for (const n of doc.nodes ?? []) visit(n);
  if (doc.root) visit(doc.root);
  if (changed && write) writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
}
console.log(`${dropped} mushroom light(s) ${write ? "taken out" : "to take out (--write to do it; close every editor tab first)"}`);
