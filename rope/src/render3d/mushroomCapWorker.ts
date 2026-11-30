// The bouncy mushroom's cap paint, painted off the page's thread
// (mushroomCapPaint.ts, paintOffThread.ts). It paints as soon as it starts,
// hands the three maps back (transferred, not copied) and has nothing more
// to do.

import { paintMushroomCap } from "./mushroomCapPaint";

const { paint, detail, emission } = paintMushroomCap();
self.postMessage([paint, detail, emission], { transfer: [paint.buffer, detail.buffer, emission.buffer] });
