// A camera path's corridors, swept off the page's thread (`pathCorridors.ts`
// `pathCorridorOffThread`): the editor asks for them on every edit of a path,
// and one sweep of the river level's route was ~150 ms of the page's frame.
//
// It runs the same modules as the page: the rule is built from the path's data
// exactly as `buildCameraRules` builds it there, and the sweep is
// `pathCorridorSweepInto` itself, so what comes back is the corridor the page
// would have swept. The outline comes back as a flat list of path commands
// (`CorridorOps`), since a Path2D cannot cross a thread.

import { buildCameraRules, type CameraRule } from "./cameraController";
import { corridorAxes, recordCorridor, type CorridorKind, type CorridorReply, type CorridorRequest } from "./pathCorridors";

self.onmessage = (e: MessageEvent<CorridorRequest>) => {
  const { id, path, kinds } = e.data;
  const rule = buildCameraRules([], [path])[0] as (CameraRule & { kind: "path" }) | undefined;
  const corridors: Partial<Record<CorridorKind, Float64Array>> = {};
  if (rule?.kind === "path") {
    for (const kind of kinds) corridors[kind] = recordCorridor(rule, corridorAxes(kind));
  }
  const reply: CorridorReply = { id, corridors };
  (self as unknown as Worker).postMessage(reply, Object.values(corridors).map((ops) => ops.buffer));
};
