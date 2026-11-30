// The generation detail budget for the game's depth of field, in world metres
// (tools/blender/foliage/stampbrush/lod.py, which derives it): past the
// focus band behind the play plane, detail finer than the blur is not grown.
// Matches render3d/depthOfField.ts: radius/H = .016 * (1 - s/d).

export const FOCUS_BAND = 1.5;
export const HIGH_BLUR = 0.016;
// The game's own lens (34 degrees vertical) as sensor height over focal length.
export const DEFAULT_SLOPE = 2 * Math.tan((34 * Math.PI) / 180 / 2);

// sensor height / focal length for the level's lens (mm, on a 24 mm sensor,
// as decoration_prepare.py sets `guide.camera`), or the game's default.
export function slopeOf(lens: number | undefined): number {
  return lens && lens > 0 ? 24 / lens : DEFAULT_SLOPE;
}

// A placed plant's budget: its nearest possible point's depth behind the
// plane (`behind`: the root's Blender y less its reach), as foliage/ops.py
// `rebuild` takes it.
export function placedTexel(behind: number, slope: number): number {
  const depth = Math.max(0, behind - FOCUS_BAND);
  return (HIGH_BLUR * slope * depth) / 2;
}

// Polygon chord error bounded in metres; never finer than authored
// (lod.py `circle_segments`).
export function circleSegments(radius: number, tolerance: number, maximum: number, minimum = 8, angle = 2 * Math.PI): number {
  if (tolerance <= 0 || radius <= 0) return maximum;
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolerance / radius)));
  return Math.min(maximum, Math.max(minimum, Math.ceil(angle / Math.max(step, 1e-8))));
}
