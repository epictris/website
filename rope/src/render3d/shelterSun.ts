// THE BAKED SUN'S SHARE (docs/lighting-and-surfaces.md, "The baked sun").
// Behind a shelter's outline the level's sun is baked (tools/blender/
// sun_bake.py): it reaches a sheltered cave through the openings in its real
// rock, dimmed by the air, and lights the lightmaps and the probe field. So
// the live sun must not light it there too. Every lit material's directional
// light is scaled by `1 - shelterSunBaked(world position)` while a bake that
// carries the sun is drawn (`useShelterSun`), and by 1 otherwise, so a level
// without such a bake draws exactly as it did.
//
// `shelterSunBaked` is sun_bake.py's `shelter_mask`, term for term: behind
// some shelter's outline AND behind its wall's front face (z < front), each
// eased over SHELTER_EDGE metres either side, the larger over the shelters.
// The bake gives a point that share of its sun, the game the rest of its
// live one, so the two hand over where they agree.
//
// HOW THE SHADERS HEAR IT: as the fog regions do (fogRegions.ts), one
// uniform object shared by reference, added at import to `UniformsLib.lights`
// and every lit `ShaderLib` entry. A shelter is a row of a float texture: its
// front and vertex count, then its outline's vertices (three's x, y).
// A program that never got the uniform reads `enabled` 0: the live sun.

import * as THREE from "three";
import { DEFAULT_SHELTER_FRONT, type ShelterData } from "../level/levelFormat";
import { placedOutline } from "./shelterCover";

// Metres either side of a shelter's outline and front face over which the
// baked share eases from 0 to 1. tools/blender/sun_bake.py SHELTER_EDGE.
export const SHELTER_EDGE = 0.25;

const state = {
  data: new THREE.DataTexture(new Float32Array(4), 1, 1, THREE.RGBAFormat, THREE.FloatType),
  count: 0,
  width: 1,
  enabled: 0,
};
state.data.needsUpdate = true;

// The shelters last written (by identity of the list), so a frame that hands
// the same list over writes nothing.
let written: readonly ShelterData[] | null = null;

// The shelters every lit program reads, and whether the sun behind them is
// baked (a bake carrying the sun is drawn). Called every frame by Scene3D.
export function useShelterSun(shelters: readonly ShelterData[] | null, baked: boolean): void {
  state.enabled = baked && shelters && shelters.length ? 1 : 0;
  if (!shelters || shelters === written) return;
  written = shelters;
  const outlines = shelters.map((s) => ({ s, o: placedOutline(s) })).filter((x) => x.o && x.o.length >= 3);
  const width = 1 + Math.max(1, ...outlines.map((x) => x.o!.length));
  const rows = Math.max(1, outlines.length);
  const values = new Float32Array(width * rows * 4);
  outlines.forEach(({ s, o }, row) => {
    const at = row * width * 4;
    values.set([s.front ?? DEFAULT_SHELTER_FRONT, o!.length, 0, 0], at);
    o!.forEach((p, k) => values.set([p.x, p.y, 0, 0], at + (k + 1) * 4));
  });
  const texture = new THREE.DataTexture(values, width, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  state.data.dispose();
  state.data = texture;
  state.count = outlines.length;
  state.width = width;
}

// What the shaders read now, for the cases.
export function shelterSunState(): Readonly<typeof state> {
  return state;
}

// The share of the sun the bake carries at `points` (three's world), as the
// shader and the bake work it out: for the cases and the editor.
export function shelterSunBaked(shelters: readonly ShelterData[], p: THREE.Vector3): number {
  let best = 0;
  for (const s of shelters) {
    const o = placedOutline(s);
    if (!o || o.length < 3) continue;
    const across = smoothstep(-SHELTER_EDGE, SHELTER_EDGE, insideDistance(o, p.x, p.y));
    const behind = smoothstep(-SHELTER_EDGE, SHELTER_EDGE, (s.front ?? DEFAULT_SHELTER_FRONT) - p.z);
    best = Math.max(best, across * behind);
  }
  return best;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// Signed distance to a closed outline: positive inside (even-odd).
function insideDistance(o: readonly THREE.Vector2[], x: number, y: number): number {
  let d2 = Infinity;
  let inside = false;
  for (let i = 0; i < o.length; i++) {
    const a = o[i]!;
    const b = o[(i + 1) % o.length]!;
    const ex = b.x - a.x, ey = b.y - a.y;
    const wx = x - a.x, wy = y - a.y;
    const t = Math.min(1, Math.max(0, (wx * ex + wy * ey) / Math.max(ex * ex + ey * ey, 1e-12)));
    const dx = wx - ex * t, dy = wy - ey * t;
    d2 = Math.min(d2, dx * dx + dy * dy);
    if ((a.y > y) !== (b.y > y) && x < a.x + ((y - a.y) * ex) / (ey === 0 ? 1e-12 : ey)) inside = !inside;
  }
  const d = Math.sqrt(d2);
  return inside ? d : -d;
}

export const SHELTER_SUN_GLSL = /* glsl */ `
struct ShelterSunUniforms { sampler2D data; int count; int width; int enabled; };
uniform ShelterSunUniforms shelterSun;
// The share of the sun the bake carries at a point of three's world.
float shelterSunBaked( vec3 p ) {
  if ( shelterSun.enabled == 0 ) return 0.0;
  float best = 0.0;
  for ( int i = 0; i < shelterSun.count; i ++ ) {
    vec4 head = texelFetch( shelterSun.data, ivec2( 0, i ), 0 );
    int n = int( head.y );
    float d2 = 1e30;
    bool inside = false;
    vec2 a = texelFetch( shelterSun.data, ivec2( n, i ), 0 ).xy;
    for ( int k = 1; k <= n; k ++ ) {
      vec2 b = texelFetch( shelterSun.data, ivec2( k, i ), 0 ).xy;
      vec2 e = b - a;
      vec2 w = p.xy - a;
      float t = clamp( dot( w, e ) / max( dot( e, e ), 1e-12 ), 0.0, 1.0 );
      vec2 q = w - e * t;
      d2 = min( d2, dot( q, q ) );
      if ( ( a.y > p.y ) != ( b.y > p.y ) && p.x < a.x + ( p.y - a.y ) * e.x / ( e.y == 0.0 ? 1e-12 : e.y ) ) inside = ! inside;
      a = b;
    }
    float d = sqrt( d2 ) * ( inside ? 1.0 : - 1.0 );
    float across = smoothstep( ${f(-SHELTER_EDGE)}, ${f(SHELTER_EDGE)}, d );
    float behind = smoothstep( ${f(-SHELTER_EDGE)}, ${f(SHELTER_EDGE)}, head.x - p.z );
    best = max( best, across * behind );
  }
  return best;
}
`;

function f(v: number): string {
  const s = String(v);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

// THE PATCH. three's directional light loop, after each light's colour is
// read: the share the bake carries taken off it. The world position from the
// view-space one, as the fog chunks recover their world z.
const ANCHOR = "getDirectionalLightInfo( directionalLight, directLight );";
const PATCHED = `${ANCHOR}
		directLight.color *= 1.0 - shelterSunBaked( ( vec4( geometryPosition - viewMatrix[ 3 ].xyz, 0.0 ) * viewMatrix ).xyz );`;

function patch(chunk: string): string {
  if (chunk.includes(PATCHED)) return chunk;
  if (chunk.split(ANCHOR).length !== 2) {
    throw new Error("shelterSun: three's lights_fragment_begin no longer reads each directional light once; the baked sun's patch matches nothing");
  }
  return chunk.replace(ANCHOR, PATCHED);
}

THREE.ShaderChunk.lights_fragment_begin = patch(THREE.ShaderChunk.lights_fragment_begin);
// Declared beside the lights' own uniforms, which every lit program includes.
if (!THREE.ShaderChunk.lights_pars_begin.includes("ShelterSunUniforms")) {
  THREE.ShaderChunk.lights_pars_begin = `${THREE.ShaderChunk.lights_pars_begin}\n${SHELTER_SUN_GLSL}`;
}
const shared = (): Record<string, THREE.IUniform> => ({ shelterSun: { value: state } });
Object.assign(THREE.UniformsLib.lights as Record<string, THREE.IUniform>, shared());
for (const shader of Object.values(THREE.ShaderLib)) {
  if ("directionalLights" in shader.uniforms) Object.assign(shader.uniforms, shared());
}
