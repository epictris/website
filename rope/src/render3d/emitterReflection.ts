// What the iron ball reflects: light, not the room (2026-12-04).
//
// The ball used to reflect a cube of the level drawn from its centre every
// frame (reflectionProbe.ts), which at DevTools' 4x CPU throttle was a fifth
// of the frame's rendering. What the ball has to show is the light around it,
// Tris said - the glowing decorations lighting it up along its edge, the sky -
// and not the rock, so the iron ball no longer has a probe (the glass ball,
// which is seen through, keeps one).
//
// WHAT IS REFLECTED, in place of three's environment reflection:
//
// - THE GLOWING DECORATIONS NEAREST THE BALL (`MAX_EMITTERS`), each a sphere
//   at the middle of its glow (glowLights.ts `approximateGlow`), as wide as
//   the glow spreads, of the radiance that keeps its power (a patch of area A
//   and radiance L glowing one way sends pi L A; a sphere of radius R and
//   radiance L' sends 4 pi^2 R^2 L'). Each is reflected as the textbook sphere
//   light is: a cone of the sphere's angular radius about the direction to
//   it, widened to the roughness's lobe where that is wider (the lobe of
//   roughness r is about 2 r^2 radians across, as the probe's mips were
//   chosen by), keeping the cone's solid angle times its radiance. What is
//   below the ball's own horizon from a point on it is hidden by the ball.
//   three's specular then applies the Fresnel term, which is what puts them
//   on the rim: at a grazing angle iron reflects nearly all of what is beside
//   it and behind it.
// - THE SKY'S LIGHT, not its picture: where the level has a light bake its
//   probe field already lights the ball's reflection, caves dark and open
//   sky bright (bakedLighting.ts), and nothing is added here; without one,
//   the environment at its roughest, which is its light and none of its
//   detail.
// - THE SUN AND THE LAMPS are three's own lights, reflected by three's own
//   direct specular, as they always were.
//
// What it does not do, and the probe did: occlusion. A glow behind rock is
// still reflected.

import * as THREE from "three";

export const MAX_EMITTERS = 8;

export interface Emitter {
  // World space, metres.
  position: THREE.Vector3;
  radius: number;
  // Linear radiance of the sphere that stands in for the glow.
  radiance: THREE.Vector3;
}

// One ball is drawn at a time, so the emitters are the module's.
const shared = {
  emitterCount: { value: 0 },
  emitterSphere: { value: Array.from({ length: MAX_EMITTERS }, () => new THREE.Vector4()) },
  emitterLight: { value: Array.from({ length: MAX_EMITTERS }, () => new THREE.Vector3()) },
  // The ball's centre (xyz) and radius (w), world space: a point of the ball
  // is its centre plus its normal times its radius.
  emitterBall: { value: new THREE.Vector4() },
  // 1 to add the environment's light, 0 where the bake carries the sky.
  emitterSkyLight: { value: 1 },
};

const PARS = /* glsl */ `
uniform int emitterCount;
uniform vec4 emitterSphere[ ${MAX_EMITTERS} ];
uniform vec3 emitterLight[ ${MAX_EMITTERS} ];
uniform vec4 emitterBall;
uniform float emitterSkyLight;
uniform float emitterIntensity;
vec3 emitterRadiance( const in vec3 viewDir, const in vec3 normal, const in float roughness ) {
  vec3 sum = vec3( 0.0 );
  #if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_CUBE_UV )
    sum += emitterSkyLight * getIBLRadiance( viewDir, normal, 1.0 );
  #endif
  vec3 reflected = reflect( - viewDir, normal );
  // As three's own: rough surfaces gather nothing from behind their tangent plane.
  reflected = normalize( mix( reflected, normal, pow4( roughness ) ) );
  vec3 r = transformDirectionByInverseViewMatrix( reflected, viewMatrix );
  vec3 n = transformDirectionByInverseViewMatrix( normal, viewMatrix );
  vec3 at = emitterBall.xyz + n * emitterBall.w;
  float lobe = 2.0 * roughness * roughness;
  vec3 glow = vec3( 0.0 );
  for ( int i = 0; i < ${MAX_EMITTERS}; i ++ ) {
    if ( i >= emitterCount ) break;
    vec3 toward = emitterSphere[ i ].xyz - at;
    float d = max( length( toward ), 1e-4 );
    vec3 dir = toward / d;
    float sinA = clamp( emitterSphere[ i ].w / d, 0.0, 1.0 );
    float a = asin( sinA );
    float w = max( a, lobe );
    float theta = acos( clamp( dot( r, dir ), - 1.0, 1.0 ) );
    // Hidden by the ball where the whole sphere is below this point's horizon.
    float seen = smoothstep( - 0.05, 0.05, dot( n, dir ) + sinA );
    glow += emitterLight[ i ] * ( a * a ) / ( w * w ) * exp( - ( theta * theta ) / ( w * w ) ) * seen;
  }
  return sum + glow * emitterIntensity;
}
`;

// three's indirect-light chunk with the environment's specular read turned
// into `emitterRadiance`. Checked, so a three upgrade that changes the chunk
// fails here instead of quietly dropping the reflection.
function lightsChunk(): string {
  let chunk = THREE.ShaderChunk.lights_fragment_maps;
  const rewrites: [string, string][] = [
    ["#if defined( USE_ENVMAP ) && defined( RE_IndirectSpecular )", "#if defined( RE_IndirectSpecular )"],
    [
      "getIBLRadiance( geometryViewDir, geometryNormal, material.roughness )",
      "emitterRadiance( geometryViewDir, geometryNormal, material.roughness )",
    ],
  ];
  for (const [from, to] of rewrites) {
    if (!chunk.includes(from)) throw new Error(`emitterReflection: three's lights_fragment_maps no longer has "${from}"`);
    chunk = chunk.replace(from, to);
  }
  return chunk;
}

// Reflect the emitters and the sky's light (see the header) on `mat`. Once.
export function wearEmitterReflection(mat: THREE.MeshStandardMaterial): void {
  if (mat.userData.emitterReflection) return;
  const intensity = { value: mat.envMapIntensity };
  mat.userData.emitterReflection = intensity;
  const prior = mat.onBeforeCompile;
  const priorKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = function (this: THREE.MeshStandardMaterial, shader, renderer) {
    prior.call(this, shader, renderer);
    Object.assign(shader.uniforms, shared, { emitterIntensity: intensity });
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", `${PARS}\nvoid main() {`)
      .replace("#include <lights_fragment_maps>", lightsChunk());
  };
  mat.customProgramCacheKey = function (this: THREE.MeshStandardMaterial) {
    return `${priorKey.call(this)}|emitter-reflection-1`;
  };
  mat.needsUpdate = true;
}

const chosen: { emitter: Emitter; score: number }[] = [];

// This frame's: the ball at `centre` (world) of `radius`, the emitters it may
// reflect (any number; the `MAX_EMITTERS` that light it most are taken), and
// whether the level's bake carries the sky's light. `on` false reflects no
// emitter (the Reflections setting's Off).
export function setEmitters(
  emitters: readonly Emitter[],
  centre: THREE.Vector3,
  radius: number,
  skyBaked: boolean,
  on: boolean,
): void {
  shared.emitterBall.value.set(centre.x, centre.y, centre.z, radius);
  shared.emitterSkyLight.value = skyBaked ? 0 : 1;
  chosen.length = 0;
  if (on) {
    for (const emitter of emitters) {
      // What it puts on the ball: its power over the square of its distance.
      const r = emitter.radiance;
      const d2 = Math.max(emitter.position.distanceToSquared(centre), radius * radius);
      const score = ((r.x + r.y + r.z) * emitter.radius * emitter.radius) / d2;
      if (!(score > 0)) continue;
      if (chosen.length < MAX_EMITTERS) chosen.push({ emitter, score });
      else {
        let weakest = 0;
        for (let i = 1; i < chosen.length; i++) if (chosen[i]!.score < chosen[weakest]!.score) weakest = i;
        if (score > chosen[weakest]!.score) chosen[weakest] = { emitter, score };
      }
    }
  }
  shared.emitterCount.value = chosen.length;
  for (let i = 0; i < chosen.length; i++) {
    const { position, radius: r, radiance } = chosen[i]!.emitter;
    shared.emitterSphere.value[i]!.set(position.x, position.y, position.z, r);
    shared.emitterLight.value[i]!.copy(radiance);
  }
}

// The sphere that stands in for a glow of `area` and mean `radiance` spread
// `extent` about its middle (see the header): as wide as the spread, and no
// smaller than a sphere of the glow's own area, at the radiance that keeps
// its power.
export function emitterSphereOf(area: number, radiance: THREE.Vector3, extent: number, out: Emitter): Emitter {
  const own = Math.sqrt(area / (4 * Math.PI));
  const radius = Math.max(extent, own);
  out.radius = radius;
  out.radiance.copy(radiance).multiplyScalar(area / (4 * Math.PI * radius * radius));
  return out;
}
