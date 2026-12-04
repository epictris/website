// The iron ball's reflection of the light around it (render3d/emitterReflection.ts),
// checked without a GPU: the sphere a glow is reflected as keeps its power, the
// ball reflects the glows that light it most, the glow's measure (glowLights.ts
// `approximateGlow`) has the area, radiance and spread a known glow has, and
// the shader patch finds three's chunk to replace.

import * as THREE from "three";
import { approximateGlow } from "../render3d/glowLights";
import { emitterSphereOf, MAX_EMITTERS, setEmitters, wearEmitterReflection, type Emitter } from "../render3d/emitterReflection";
import type { CaseResult } from "./render3dCases";

export function emitterReflectionCases(): CaseResult[] {
  const results: CaseResult[] = [];
  const near = (a: number, b: number, tol = 1e-9): boolean => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
  const sphere = (area: number, radiance: THREE.Vector3, extent: number): Emitter =>
    emitterSphereOf(area, radiance, extent, { position: new THREE.Vector3(), radius: 0, radiance: new THREE.Vector3() });

  // A patch of area A and radiance L glowing one way sends pi L A; the sphere
  // standing in for it, radius R and radiance L', sends 4 pi^2 R^2 L'.
  {
    const L = new THREE.Vector3(0.6, 0.9, 0.2);
    const spread = sphere(0.05, L, 0.4);
    const compact = sphere(2, L, 0.01);
    const power = (e: Emitter): number => 4 * Math.PI * Math.PI * e.radius * e.radius * e.radiance.y;
    results.push({
      name: "emitter reflection: the sphere a glow is reflected as keeps the glow's power",
      pass: near(power(spread), Math.PI * 0.9 * 0.05) && near(power(compact), Math.PI * 0.9 * 2) &&
        near(spread.radiance.x / spread.radiance.y, 0.6 / 0.9),
      detail: `spread ${power(spread).toFixed(5)} vs ${(Math.PI * 0.9 * 0.05).toFixed(5)}, compact ${power(compact).toFixed(4)}`,
    });
    results.push({
      name: "emitter reflection: the sphere is as wide as the glow spreads, and no smaller than its own area",
      pass: spread.radius === 0.4 && near(compact.radius, Math.sqrt(2 / (4 * Math.PI))),
      detail: `spread ${spread.radius}, compact ${compact.radius.toFixed(4)}`,
    });
  }

  // The ball takes the MAX_EMITTERS that light it most (power over distance
  // squared), none with the setting off, and reads the sky from the bake when
  // there is one.
  {
    const ball = new THREE.Vector3(0, 0, 0);
    const emitters: Emitter[] = [];
    for (let i = 0; i < MAX_EMITTERS + 4; i++) {
      emitters.push({ position: new THREE.Vector3(1 + i, 0, 0), radius: 0.2, radiance: new THREE.Vector3(1, 1, 1) });
    }
    // A far, bright one outranks a near, faint one.
    emitters.push({ position: new THREE.Vector3(0, 30, 0), radius: 3, radiance: new THREE.Vector3(5, 5, 5) });
    const mat = new THREE.MeshStandardMaterial();
    wearEmitterReflection(mat);
    const shader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    mat.onBeforeCompile(shader, null as unknown as THREE.WebGLRenderer);
    const u = shader.uniforms as Record<string, { value: unknown }>;
    setEmitters(emitters, ball, 0.25, true, true);
    const count = u["emitterCount"]!.value as number;
    const spheres = (u["emitterSphere"]!.value as THREE.Vector4[]).slice(0, count);
    const xs = spheres.map((s) => s.x).sort((a, b) => a - b);
    const tookBright = spheres.some((s) => s.y === 30);
    const nearest = xs.filter((x) => x > 0.5);
    results.push({
      name: "emitter reflection: the ball reflects the glows that light it most, no more than the most it takes",
      pass: count === MAX_EMITTERS && tookBright && nearest.length === MAX_EMITTERS - 1 && nearest.every((x, i) => x === 1 + i) &&
        u["emitterSkyLight"]!.value === 0,
      detail: `${count} taken, the bright far one ${tookBright}, nearest ${nearest.join(",")}, sky from the bake ${u["emitterSkyLight"]!.value === 0}`,
    });
    setEmitters(emitters, ball, 0.25, false, false);
    results.push({
      name: "emitter reflection: with Reflections off no glow is reflected, and with no bake the sky's light is the environment's",
      pass: u["emitterCount"]!.value === 0 && u["emitterSkyLight"]!.value === 1,
      detail: `count ${u["emitterCount"]!.value}, sky light ${u["emitterSkyLight"]!.value}`,
    });
    results.push({
      name: "emitter reflection: the patch replaces three's environment specular read with the emitters'",
      pass: shader.fragmentShader.includes("emitterRadiance( geometryViewDir, geometryNormal, material.roughness )") &&
        shader.fragmentShader.includes("uniform vec4 emitterSphere[ 8 ]") &&
        !shader.fragmentShader.includes("#include <lights_fragment_maps>"),
      detail: "lights_fragment_maps rewritten",
    });
    mat.dispose();
  }

  // A glowing square, 2 m on a side, two triangles of 2 m^2: its area, its
  // radiance and the spread of its triangles' middles about its middle.
  {
    const geometry = new THREE.PlaneGeometry(2, 2);
    const material = new THREE.MeshStandardMaterial({ emissive: new THREE.Color(0.5, 1, 0.25), emissiveIntensity: 2 });
    const root = new THREE.Group();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(3, 1, -2);
    root.add(mesh);
    root.updateMatrixWorld(true);
    const glow = approximateGlow(root, root)!;
    // The middles of the two halves sit at (±1/3, ∓1/3) from the square's.
    const spread = Math.sqrt(2 / 9);
    results.push({
      name: "emitter reflection: a glow is measured with its area, its radiance and its spread",
      pass: near(glow.area, 4) && near(glow.radiance.x, 1) && near(glow.radiance.y, 2) && near(glow.radiance.z, 0.5) &&
        near(glow.extent, spread, 1e-6) && glow.position.distanceTo(new THREE.Vector3(3, 1, -2)) < 1e-9,
      detail: `area ${glow.area}, radiance ${glow.radiance.toArray().map((v) => v.toFixed(3))}, extent ${glow.extent.toFixed(4)} (want ${spread.toFixed(4)})`,
    });
    geometry.dispose();
    material.dispose();
  }
  return results;
}
