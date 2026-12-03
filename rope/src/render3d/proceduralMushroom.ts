import * as THREE from 'three';
import { MUSHROOM_EMISSION, type MushroomParameters } from '../level/mushroom';
import { CAP_PAINT_SIZE, capPaintStandIn, paintMushroomCap } from './mushroomCapPaint';
import { onPage, paintOffThread } from './paintOffThread';

// One shared procedural paint map; dimensions only change the mesh.
let capPaint: THREE.DataTexture | undefined;
let capDetail: THREE.DataTexture | undefined;
let capEmission: THREE.DataTexture | undefined;

// The cap's three maps (mushroomCapPaint.ts), made once for the page. On a
// page they are painted in a worker - about 0.8 s that used to hold up the
// first draw of every level with a mushroom in it - and stand in flat until
// the paint lands (paintOffThread.ts). A bun script (the light bake's export,
// the tests) paints them where it is.
function makeCapMaps(): void {
  const page = onPage();
  const maps = page ? capPaintStandIn() : paintMushroomCap();
  const makeTexture = (data: Uint8Array<ArrayBuffer>) => {
    const texture = new THREE.DataTexture(data,CAP_PAINT_SIZE,CAP_PAINT_SIZE);
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
    return texture;
  };
  const paint = capPaint = makeTexture(maps.paint);
  const detail = capDetail = makeTexture(maps.detail);
  const emission = capEmission = makeTexture(maps.emission);
  if (!page) return;
  paintOffThread(
    [{ data: maps.paint, texture: paint }, { data: maps.detail, texture: detail }, { data: maps.emission, texture: emission }],
    () => new Worker(new URL('./mushroomCapWorker.ts', import.meta.url), { type: 'module' }),
    () => {
      const painted = paintMushroomCap();
      return [painted.paint, painted.detail, painted.emission];
    },
    'mushroom cap paint',
  );
}

// THE MUSHROOM'S OWN LIGHT sits inside its cap (`mushroomCapCentre`) and is
// for what is AROUND it: the mushroom itself glows by its emission alone. So a
// point light inside the cap neither lights the cap, the rim, the gills or the
// stem nor is blocked by them, whatever way their faces point (every material
// here is double sided) and whether or not the light casts shadows. "Inside"
// is the cap's box in the mushroom's own frame - its width across, from below
// the gill folds to the crown - so another lamp beside or above the mushroom
// lights it as any lamp does.
//
// The test is the same in both passes: the light's world position carried
// into the mushroom's frame (`selfFrame`, world to the mushroom's group,
// refreshed before each draw and each shadow pass), then against the box.
const SELF_LIGHT_GLSL = /* glsl */ `
uniform mat4 selfFrame;
uniform vec3 selfCap;
bool insideOwnCap( vec3 world ) {
  vec3 p = ( selfFrame * vec4( world, 1.0 ) ).xyz;
  return length( p.xz ) <= selfCap.x && p.y >= selfCap.y && p.y <= selfCap.z;
}
`;
const POINT_LIGHT_INFO = "getPointLightInfo( pointLight, geometryPosition, directLight );";
// The lit pass's point lights are in view space; `viewMatrix` is rigid, so
// its inverse is the transposed rotation about the translation.
const SKIP_OWN_LIGHT = `${POINT_LIGHT_INFO}
    if ( insideOwnCap( transpose( mat3( viewMatrix ) ) * ( pointLight.position - viewMatrix[ 3 ].xyz ) ) ) directLight.color = vec3( 0.0 );`;

// THE SURFACES' VERTEX DATA, by the parameters they were built from: a
// function of the three numbers alone, and ~8 ms a mushroom to work out, which
// every build of a level's scene paid again for every mushroom in it (~200 ms
// of the editor's ▶ Test prebuild on `ball`, trace 2026-11-28). Each mushroom
// still gets geometries of its own around the shared arrays, so whoever owns a
// mushroom disposes it as before - a geometry's dispose frees its GPU buffers,
// not its arrays - and nothing writes to them after they are built.
interface SurfaceArrays {
  position: Float32Array;
  color: Float32Array;
  normal: Float32Array;
  index: THREE.BufferAttribute;
}
const surfaceCache = new Map<string, SurfaceArrays>();
// A level holds a few distinct sizes; this only stops an editor session that
// types many of them from growing without end.
const SURFACE_CACHE_LIMIT = 256;

// THE SURFACES' RESOLUTION, rows down each surface and sides round it: as fine
// as the shape it samples and no finer. The cap is a smooth dome whose finest
// detail round the edge is the 13-cycle ripple of `edgeY` (96 sides, seven a
// cycle; the paint, bump and spots are a texture, not geometry), the rim a
// half-round roll of the same edge, the gills 48 ridges round (288 sides, six
// a ridge), and the stem a bent tube. They were 48x192, 10x192, 24x384 and
// 40x64 - 45,824 triangles a mushroom, drawn in the depth prepass, the colour
// pass and every shadow map, so BALL's 30 mushrooms put 1.33 million triangles
// into each of them (`session-298f`, 2026-12-03). Now 8,064.
const CAP_ROWS = 16;
const CAP_SIDES = 96;
const RIM_ROWS = 4;
const GILL_ROWS = 12;
const GILL_SIDES = 288;
const STEM_ROWS = 12;
const STEM_SIDES = 32;

/**
 * Organic bell with rounded rim, luminous gills and fibrous stem. `glow` is the
 * level's `mushroomGlow` (`mushroomGlowOf`), a multiplier on how brightly every
 * surface glows (`MUSHROOM_EMISSION`).
 */
export function proceduralMushroom(p: MushroomParameters, glow = 1): THREE.Group {
  const sizeKey = `${p.width},${p.capHeight},${p.stemHeight}`;
  // Which surface this is, in the fixed order they are built.
  let surfaceCount = 0;
  const group = new THREE.Group();
  const selfUniforms = {
    selfFrame: { value: new THREE.Matrix4() },
    // Radius across, then the lowest and highest y counted as inside.
    selfCap: { value: new THREE.Vector3(p.width * .5, -p.capHeight * .5, p.capHeight) },
  };
  const refreshFrame = (): void => {
    selfUniforms.selfFrame.value.copy(group.matrixWorld).invert();
  };
  // Every material here compiles the SAME code (three caches a program by
  // `onBeforeCompile`'s source, so one function making two shaders would hand
  // one material the other's): emission follows the vertex paint as well as
  // the body's waking light (inert without vertex colours, as on the cap), and
  // the mushroom is lit by every light but its own (see SELF_LIGHT_GLSL).
  const patch = (material: THREE.MeshStandardMaterial): void => {
    // Said on the material too, for what reads its emission without its
    // shader: the glow-light preview (glowLights.ts) and the light bake's
    // export of it (scripts/mushroomGlb.ts). A clone carries it.
    material.userData["emissionByVertexColor"] = true;
    material.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n#ifdef USE_COLOR\n totalEmissiveRadiance *= vColor.rgb;\n#endif');
      Object.assign(shader.uniforms, selfUniforms);
      const lights = THREE.ShaderChunk.lights_fragment_begin;
      if (!lights.includes(POINT_LIGHT_INFO)) throw new Error("proceduralMushroom: three's point-light loop changed; the own-light exclusion needs updating");
      shader.fragmentShader = SELF_LIGHT_GLSL + shader.fragmentShader.replace("#include <lights_fragment_begin>", lights.replace(POINT_LIGHT_INFO, SKIP_OWN_LIGHT));
    };
  };
  // ...and left out of its own light's shadow (a point light's shadow is
  // drawn with the mesh's distance material, the light at `referencePosition`).
  const shadowMaterial = new THREE.MeshDistanceMaterial();
  shadowMaterial.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, selfUniforms);
    shader.fragmentShader = SELF_LIGHT_GLSL + shader.fragmentShader.replace("void main() {", "void main() {\n\tif ( insideOwnCap( referencePosition ) ) discard;");
  };
  const purple = new THREE.Color('#a75cc8');
  const cyan = new THREE.Color('#91deed'), dark = new THREE.Color('#293653');
  const lip = Math.min(p.width*.009, p.capHeight*.11, p.stemHeight*.075);
  const maturity = THREE.MathUtils.clamp(p.width/(p.capHeight*4), .4, 1);
  const phase = p.width*1.7 + p.stemHeight*2.3;
  const wave = (a: number) => .55*Math.sin(5*a+phase) + .3*Math.sin(3*a-.8) + .15*Math.sin(9*a+.4);
  const edgeRadius = (a: number) => p.width*.5*(1-.018*maturity*(1+wave(a)));
  const edgeY = (a: number) => lip*(.6*wave(a)+.16*Math.sin(13*a+phase));
  const lipAt = (a: number) => lip*(.8+.16*Math.sin(5*a+phase)+.08*Math.sin(11*a-.4));
  function surface(rows: number, sides: number, sample: (t: number, a: number) => { point: number[]; color: THREE.Color }, glow: number, reverse = false) {
    const cacheKey = `${sizeKey}#${surfaceCount++}`;
    let arrays = surfaceCache.get(cacheKey);
    if (!arrays) {
      const positions: number[] = [], colors: number[] = [], indices: number[] = [];
      for (let j = 0; j <= rows; j++) for (let i = 0; i <= sides; i++) {
        const s = sample(j / rows, i / sides * Math.PI * 2);
        positions.push(...s.point); colors.push(s.color.r, s.color.g, s.color.b);
      }
      for (let j = 0; j < rows; j++) for (let i = 0; i < sides; i++) {
        const k = j * (sides + 1) + i;
        indices.push(k, k + sides + 1, k + 1, k + 1, k + sides + 1, k + sides + 2);
      }
      const built = new THREE.BufferGeometry();
      built.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      built.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      if (reverse) for (let i = 0; i < indices.length; i += 3) [indices[i], indices[i+1]] = [indices[i+1]!, indices[i]!];
      built.setIndex(indices); built.computeVertexNormals();
      arrays = {
        position: built.getAttribute('position').array as Float32Array,
        color: built.getAttribute('color').array as Float32Array,
        normal: built.getAttribute('normal').array as Float32Array,
        index: built.getIndex()!,
      };
      if (surfaceCache.size >= SURFACE_CACHE_LIMIT) surfaceCache.clear();
      surfaceCache.set(cacheKey, arrays);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(arrays.position, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(arrays.color, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(arrays.normal, 3));
    geometry.setIndex(new THREE.BufferAttribute(arrays.index.array, 1));
    const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: .58, metalness: .05, side: THREE.DoubleSide });
    material.emissive.set('#ffffff'); material.emissiveIntensity = glow;
    patch(material);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.customDistanceMaterial = shadowMaterial;
    // Before the draw and before a shadow pass, which comes first in a frame.
    mesh.onBeforeRender = refreshFrame;
    mesh.onBeforeShadow = refreshFrame;
    group.add(mesh);
    return mesh;
  }
  const cap = surface(CAP_ROWS, CAP_SIDES, (t, a) => {
    const angle = t*Math.PI/2, r = Math.sin(angle), crown = Math.cos(angle);
    const thickness = lipAt(a);
    const radius = (edgeRadius(a)-thickness)*r;
    return { point: [radius*Math.cos(a)+p.width*.025*crown*crown,
      thickness+(p.capHeight-thickness)*crown+edgeY(a)*r*r,
      radius*Math.sin(a)+p.width*.012*crown*crown], color: purple };
  }, MUSHROOM_EMISSION.cap * glow, true);
  if (!capPaint) makeCapMaps();
  const texture = capPaint!;
  const projectPaint = (geometry: THREE.BufferGeometry) => {
    const positions = geometry.getAttribute('position');
    const uv = new Float32Array(positions.count*2);
    for (let i = 0; i < positions.count; i++) {
      uv[2*i] = positions.getX(i)/p.width+.5;
      uv[2*i+1] = positions.getZ(i)/p.width+.5;
    }
    geometry.setAttribute('uv', new THREE.BufferAttribute(uv,2));
  };
  projectPaint(cap.geometry);
  cap.material.vertexColors = false;
  cap.material.map = texture;
  cap.material.emissiveMap = capEmission!;
  cap.material.bumpMap = capDetail!;
  cap.material.bumpScale = Math.min(p.width*.003,lip*.3);
  cap.material.roughnessMap = capDetail!;
  cap.material.roughness = 1;
  // The rolled edge uses the cap's paint, bump and roughness continuously.
  const rim = surface(RIM_ROWS, CAP_SIDES, (t,a) => {
    const thickness = lipAt(a);
    const arc = t*Math.PI, radius = edgeRadius(a)-thickness+thickness*Math.sin(arc);
    return { point: [radius*Math.cos(a),edgeY(a)+thickness*Math.cos(arc),radius*Math.sin(a)], color: purple };
  },0,true);
  projectPaint(rim.geometry);
  rim.material.dispose();
  rim.material = cap.material.clone();
  rim.material.emissiveIntensity = 0;
  // A clone does not carry `onBeforeCompile`.
  patch(rim.material);
  // Average the join normals so the edge does not read as a separate trim.
  const capNormals = cap.geometry.getAttribute('normal');
  const rimNormals = rim.geometry.getAttribute('normal');
  const normal = new THREE.Vector3(), other = new THREE.Vector3();
  for (let i = 0; i <= CAP_SIDES; i++) {
    const last = CAP_ROWS*(CAP_SIDES+1)+i;
    normal.fromBufferAttribute(capNormals,last);
    other.fromBufferAttribute(rimNormals,i);
    normal.add(other).normalize();
    capNormals.setXYZ(last,normal.x,normal.y,normal.z);
    rimNormals.setXYZ(i,normal.x,normal.y,normal.z);
  }
  surface(GILL_ROWS, GILL_SIDES, (t,a) => {
    const thickness = lipAt(a);
    const radius = (edgeRadius(a)-thickness)*t;
    const ridge = (.5+.5*Math.cos(a*48+.35*Math.sin(t*5)))**6;
    const fold = Math.sin(t*Math.PI);
    return { point: [radius*Math.cos(a),-thickness+edgeY(a)*t*t-lip*4.6*ridge*fold,radius*Math.sin(a)],
      color: dark.clone().lerp(cyan,.18+.65*ridge*fold) };
  // The gills glow by their paint: the cyan ridges bright, the dark troughs
  // between them barely, so the folds read in light of their own.
  },MUSHROOM_EMISSION.gills * glow);
  surface(STEM_ROWS, STEM_SIDES, (t,a) => {
    const fiber = Math.sin(a*27+t*7)*Math.sin(a*11-t*13);
    const radius = p.width*(.026+.022*(1-t)**5+.038*t**8)*(1+.008*fiber+.025*Math.sin(a*3+t*4));
    const bend = Math.sin(t*Math.PI);
    return { point: [p.width*.045*bend+radius*Math.cos(a),-p.stemHeight+(p.stemHeight-lip)*t,
      p.width*.022*bend*Math.sin(t*3)+radius*Math.sin(a)],
      color: dark.clone().lerp(cyan,.16+.48*t+.012*fiber) };
  },MUSHROOM_EMISSION.stem * glow);
  return group;
}
