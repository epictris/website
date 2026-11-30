// The roots' procedural bark, painted off the page's thread (rootBarkPaint.ts,
// paintOffThread.ts). It paints as soon as it starts, hands the three maps
// back (transferred, not copied) and has nothing more to do.

import { paintRootBark } from "./rootBarkPaint";

const { albedo, normals, roughness } = paintRootBark();
self.postMessage([albedo, normals, roughness], { transfer: [albedo.buffer, normals.buffer, roughness.buffer] });
