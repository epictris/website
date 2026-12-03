import * as THREE from "three";
import { skinnedBoundingBox } from "./skinnedBounds";

const EDGES = [[0,1],[2,3],[4,5],[6,7],[0,2],[1,3],[4,6],[5,7],[0,4],[1,5],[2,6],[3,7]];
const corners = () => Array.from({ length: 8 }, () => new THREE.Vector3());

// THE STATIC SHADOW (2026-12-03). The sun's map was drawn from scratch every
// frame: on BALL at the mine platform that was 714 casters, the largest pass of
// the frame by draw calls (session-385f), and nearly every one of them a rock
// or a model part that had not moved since the level was built.
//
// So the casters are split by whether they move. A caster that has held still
// long enough (`STILL_FRAMES`) is drawn into a STATIC depth map, once, covering
// the shadow's frame and a margin of a quarter of it on every side; each frame
// draws only the other casters into the live map and then lays the static
// depth into it (`composite`: the nearer of the two, per texel). The static map
// is on the live map's own texel grid - the same texel size, a centre snapped
// to whole texels - and under the same light position along the sun and the
// same near and far planes, so the depth it holds for a texel is the depth the
// live pass would have written there, and the copy is a whole-texel offset.
//
// It is redrawn when it no longer describes the frame: the view leaves its
// margin, the frame grows, a caster in it moves, appears or disappears, a
// caster rises past its light position, a receiver lies past its far plane,
// or enough casters have settled since it was drawn to be worth taking out of
// every frame (`SETTLED_REDRAW`).
//
// What "moves" is decided from what three draws: the world matrix, the
// geometry and its position attribute's version, an instanced mesh's matrices.
// A skinned or morphed mesh and one with a depth material of its own (which
// may move its vertices in the shader: the swaying glow flora, the vine tubes)
// always count as moving. A caster that has moved since it was first seen (the
// ball, a lantern that swung) has to hold still for longer (`MOVER_STILL_
// FRAMES`) before it is taken, so a thing that rests and moves on does not
// redraw the static map every time it sets off.
//
// Without a renderer behind it (`useStaticMap` off: a case, a headless build)
// the fit is the one it always was, the frame's own light position and depth
// range.

// Frames a caster must hold still before the static map takes it.
const STILL_FRAMES = 30;
const MOVER_STILL_FRAMES = 600;
// Casters that have settled outside the static map before it is redrawn to
// take them: each costs a draw call every frame until then. Fewer for a map
// that holds fewer (an empty one takes the first that settles).
const SETTLED_REDRAW = 24;
// The margin round the frame the static map covers, a fraction of the frame
// a side: the view can drift this far before the map is redrawn.
const MARGIN = 0.25;
// Headroom above the casters (metres along the sun) and below the receivers
// the static map's depth range is given, so a caster that rises a little or a
// receiver a little deeper does not redraw it.
const HEADROOM_UP = 3;
const HEADROOM_DOWN = 6;

interface Tracked {
  mesh: THREE.Mesh;
  // The last frame it was seen visible, in the fit's frame count.
  seen: number;
  // Frames since it last moved, and how many times it has moved after being
  // still (being seen again after a while is not a move).
  still: number;
  moves: number;
  // Whether it can ever be static (see the header).
  canSettle: boolean;
  matrix: Float32Array;
  geometry: THREE.BufferGeometry | null;
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
  positionVersion: number;
  instanceVersion: number;
  // An instanced mesh's own bounds, last frame's.
  local: THREE.Box3;
  // World bounds, and as a caster in the light's basis.
  box: THREE.Box3;
  basis: THREE.Box3;
  // In the static map as it was last laid out.
  inStatic: boolean;
  // Whether it cast a shadow when last seen.
  castShadow: boolean;
}

interface StaticMap {
  target: THREE.WebGLRenderTarget;
  // Centre (light basis), extent and texels.
  cx: number;
  cy: number;
  width: number;
  height: number;
  texelsX: number;
  texelsY: number;
  // The frame's size when it was laid out (the frame only grows).
  frameWidth: number;
  frameHeight: number;
  lightZ: number;
  far: number;
  members: Tracked[];
  // Drawn yet: a map is laid out in `fit` and drawn by the shadow pass.
  drawn: boolean;
}

// The sun each fit draws for, so the wrapped shadow pass can find it (a
// WeakMap rather than `userData`, which three deep-copies through JSON).
const fitOf = new WeakMap<THREE.Light, SunShadowFit>();

// One shadow pass, fitted to visible receivers and extended upstream to every
// potentially overlapping caster. Bounds are conservative: they may admit an
// extra caster, but never discard one just because it is offscreen.
export class SunShadowFit {
  private readonly view = new THREE.Frustum();
  private readonly projection = new THREE.Matrix4();
  private readonly basis = new THREE.Matrix4();
  private readonly rotation = new THREE.Matrix4();
  private readonly box = new THREE.Box3();
  private readonly receivers = new THREE.Box3();
  private readonly boxPoints = corners();
  private readonly viewPoints = corners();
  private readonly boxPlanes = Array.from({ length: 6 }, () => new THREE.Plane());
  private readonly point = new THREE.Vector3();
  private readonly origin = new THREE.Vector3();
  private readonly direction = new THREE.Vector3();
  private width = 30;
  private height = 30;

  private frameCount = 0;
  private readonly tracked = new Map<THREE.Mesh, Tracked>();
  private readonly casters: Tracked[] = [];
  // The direction the basis boxes were made in: a new sun direction re-bases
  // every caster.
  private readonly basisDirection = new THREE.Vector3(NaN, NaN, NaN);
  private staticOn = false;
  private staticMap: StaticMap | null = null;
  // What this frame's shadow pass needs of the static map, from `fit`.
  private redraw = false;
  private offsetX = 0;
  private offsetY = 0;
  private live = false;

  // Let the shadow pass draw still casters once into a static map (see the
  // header). Drawn only through a renderer `installStaticSunShadow` wrapped.
  useStaticMap(sun: THREE.DirectionalLight, on: boolean): void {
    this.staticOn = on;
    if (on) fitOf.set(sun, this);
    else {
      fitOf.delete(sun);
      this.dropStaticMap();
    }
  }

  fit(scene: THREE.Scene, camera: THREE.Camera, sun: THREE.DirectionalLight): void {
    this.live = false;
    // As three's renderer does: a caller that has switched the scene's auto
    // update off has updated it for the frame already (Scene3D.render).
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    const frame = ++this.frameCount;
    this.direction.subVectors(sun.position, sun.target.position).normalize();
    // Use exactly the same basis as the shadow camera, including its vertical
    // light fallback, rather than maintaining a second lookAt convention.
    this.rotation.lookAt(this.direction, this.origin.set(0, 0, 0), sun.shadow.camera.up);
    this.basis.copy(this.rotation).transpose();
    const rebased = !this.basisDirection.equals(this.direction);
    if (rebased) {
      this.basisDirection.copy(this.direction);
      this.dropStaticMap();
    }
    this.projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.view.setFromProjectionMatrix(this.projection);
    for (let i = 0; i < 8; i++) {
      this.viewPoints[i].set(i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1).unproject(camera);
    }
    this.receivers.makeEmpty();
    const casters = this.casters;
    casters.length = 0;
    let staticBroken = false;
    scene.traverseVisible(object => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || !mesh.layers.test(camera.layers) || (!mesh.castShadow && !mesh.receiveShadow)) return;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      if (!materials.some(material => material.visible)) return;
      const tracked = this.track(mesh, frame, rebased);
      if (tracked.inStatic && (tracked.still === 0 || !mesh.castShadow)) staticBroken = true;
      tracked.castShadow = mesh.castShadow;
      if (tracked.box.isEmpty()) return;
      if (mesh.castShadow) casters.push(tracked);
      if (mesh.receiveShadow && this.view.intersectsBox(tracked.box)) this.includeReceiver(tracked.box);
    });
    // A member no longer drawn (hidden, removed) leaves its shadow behind in
    // the static map.
    const map = this.staticMap;
    if (map) for (const member of map.members) if (member.seen !== frame) staticBroken = true;
    if (this.tracked.size > 2 * casters.length + 512) this.forget(frame);
    if (this.receivers.isEmpty()) return;

    // Leave room for PCF and the half-texel rounding below. Grow in discrete
    // steps, never shrink during a level: moving past a small prop must not
    // continually change the texel scale of every shadow in the scene.
    const guardTexels = Math.ceil(sun.shadow.radius) + 2;
    const mapSize = sun.shadow.mapSize;
    while (this.width * (1 - 2 * guardTexels / mapSize.x) < this.receivers.max.x - this.receivers.min.x) this.width *= 2;
    while (this.height * (1 - 2 * guardTexels / mapSize.y) < this.receivers.max.y - this.receivers.min.y) this.height *= 2;
    const tx = this.width / mapSize.x, ty = this.height / mapSize.y;
    const cx = Math.round((this.receivers.min.x + this.receivers.max.x) / 2 / tx) * tx;
    const cy = Math.round((this.receivers.min.y + this.receivers.max.y) / 2 / ty) * ty;
    const upstream = this.upstream(cx, cy, this.width, this.height);
    // +z points toward the sun. Move the light past all upstream casters;
    // increasing far alone would still clip them at the near plane.
    let lightZ = Math.ceil(upstream + 2);
    let far = Math.max(1, Math.ceil(lightZ - this.receivers.min.z + 2));

    if (this.staticOn) {
      const fits = map !== null && !staticBroken &&
        map.frameWidth === this.width && map.frameHeight === this.height &&
        Math.abs(cx - map.cx) + this.width / 2 <= map.width / 2 + tx / 2 &&
        Math.abs(cy - map.cy) + this.height / 2 <= map.height / 2 + ty / 2 &&
        lightZ <= map.lightZ &&
        Math.ceil(map.lightZ - this.receivers.min.z + 2) <= map.far &&
        this.settledOutside(map, frame) < Math.min(SETTLED_REDRAW, Math.max(1, map.members.length));
      if (!fits) {
        this.layOutStaticMap(sun, cx, cy, tx, ty, frame);
        this.redraw = true;
      }
      const laid = this.staticMap!;
      lightZ = laid.lightZ;
      far = laid.far;
      this.offsetX = Math.round((cx - this.width / 2 - (laid.cx - laid.width / 2)) / tx);
      this.offsetY = Math.round((cy - this.height / 2 - (laid.cy - laid.height / 2)) / ty);
      this.live = true;
    }

    sun.position.set(cx, cy, lightZ).applyMatrix4(this.rotation);
    sun.target.position.copy(sun.position).sub(this.direction);
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    const shadow = sun.shadow.camera;
    shadow.left = -this.width / 2;
    shadow.right = this.width / 2;
    shadow.bottom = -this.height / 2;
    shadow.top = this.height / 2;
    shadow.near = 0.5;
    shadow.far = far;
    // Preserve the previous world-space depth bias as the depth range varies.
    sun.shadow.bias = -0.0008 * (75 - 0.5) / (shadow.far - shadow.near);
    shadow.updateProjectionMatrix();
  }

  // The highest point (light basis z) of a caster whose box overlaps the
  // rect, and at least the receivers' top.
  private upstream(cx: number, cy: number, width: number, height: number): number {
    let upstream = this.receivers.max.z;
    for (const caster of this.casters) {
      const b = caster.basis;
      if (b.max.x < cx - width / 2 || b.min.x > cx + width / 2 ||
          b.max.y < cy - height / 2 || b.min.y > cy + height / 2 ||
          b.max.z < this.receivers.min.z) continue;
      upstream = Math.max(upstream, b.max.z);
    }
    return upstream;
  }

  private settles(caster: Tracked, frame: number): boolean {
    return caster.canSettle && caster.seen === frame &&
      caster.still >= (caster.moves > 0 ? MOVER_STILL_FRAMES : STILL_FRAMES);
  }

  private overlapsMap(caster: Tracked, map: { cx: number; cy: number; width: number; height: number }): boolean {
    const b = caster.basis;
    return !(b.max.x < map.cx - map.width / 2 || b.min.x > map.cx + map.width / 2 ||
      b.max.y < map.cy - map.height / 2 || b.min.y > map.cy + map.height / 2);
  }

  // Casters that have settled since the static map was laid out, and would be in it.
  private settledOutside(map: StaticMap, frame: number): number {
    let count = 0;
    for (const caster of this.casters) {
      if (!caster.inStatic && this.settles(caster, frame) && this.overlapsMap(caster, map)) count++;
    }
    return count;
  }

  private layOutStaticMap(sun: THREE.DirectionalLight, cx: number, cy: number, tx: number, ty: number, frame: number): void {
    const mapSize = sun.shadow.mapSize;
    const marginX = Math.round(mapSize.x * MARGIN), marginY = Math.round(mapSize.y * MARGIN);
    const texelsX = mapSize.x + 2 * marginX, texelsY = mapSize.y + 2 * marginY;
    let map = this.staticMap;
    if (!map || map.texelsX !== texelsX || map.texelsY !== texelsY) {
      this.dropStaticMap();
      // Depth is all it holds; the colour attachment three insists on is the
      // smallest it offers.
      const target = new THREE.WebGLRenderTarget(texelsX, texelsY, {
        format: THREE.RedFormat,
        type: THREE.UnsignedByteType,
        generateMipmaps: false,
        depthBuffer: true,
      });
      const depth = new THREE.DepthTexture(texelsX, texelsY, THREE.UnsignedIntType);
      depth.format = THREE.DepthFormat;
      depth.minFilter = THREE.NearestFilter;
      depth.magFilter = THREE.NearestFilter;
      depth.compareFunction = null;
      target.depthTexture = depth;
      target.texture.name = "sun.staticShadow";
      map = { target, cx: 0, cy: 0, width: 0, height: 0, texelsX, texelsY, frameWidth: 0, frameHeight: 0, lightZ: 0, far: 0, members: [], drawn: false };
      this.staticMap = map;
    }
    for (const member of map.members) member.inStatic = false;
    map.members.length = 0;
    map.cx = cx;
    map.cy = cy;
    map.width = texelsX * tx;
    map.height = texelsY * ty;
    map.frameWidth = this.width;
    map.frameHeight = this.height;
    // Every caster over the whole map, moving ones included, sets the light
    // position, so that one anywhere the view may drift to is under it, with
    // headroom for one that rises.
    map.lightZ = Math.ceil(this.upstream(cx, cy, map.width, map.height) + 2 + HEADROOM_UP);
    map.far = Math.max(1, Math.ceil(map.lightZ - this.receivers.min.z + 2 + HEADROOM_DOWN));
    for (const caster of this.casters) {
      if (!this.settles(caster, frame) || !this.overlapsMap(caster, map)) continue;
      caster.inStatic = true;
      map.members.push(caster);
    }
    map.drawn = false;
  }

  private dropStaticMap(): void {
    if (!this.staticMap) return;
    for (const member of this.staticMap.members) member.inStatic = false;
    this.staticMap.target.depthTexture?.dispose();
    this.staticMap.target.dispose();
    this.staticMap = null;
  }

  // The mesh's record, its bounds refreshed if it moved since the last frame.
  private track(mesh: THREE.Mesh, frame: number, rebased: boolean): Tracked {
    let t = this.tracked.get(mesh);
    const geometry = mesh.geometry;
    const position = geometry.getAttribute("position") ?? null;
    const instanced = (mesh as THREE.InstancedMesh).isInstancedMesh === true;
    const skinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh === true;
    const e = mesh.matrixWorld.elements;
    let moved = false;
    let fresh = false;
    if (!t) {
      t = {
        mesh, seen: frame, still: 0, moves: 0,
        canSettle: true,
        matrix: new Float32Array(16),
        geometry: null, position: null, positionVersion: -1, instanceVersion: -1,
        local: new THREE.Box3(), box: new THREE.Box3(), basis: new THREE.Box3(),
        inStatic: false, castShadow: mesh.castShadow,
      };
      this.tracked.set(mesh, t);
      fresh = true;
    }
    t.canSettle = !skinned && !mesh.customDepthMaterial && !geometry.morphAttributes.position &&
      !(mesh.morphTargetInfluences && mesh.morphTargetInfluences.length > 0);
    const m = t.matrix;
    for (let i = 0; i < 16; i++) {
      if (m[i] !== Math.fround(e[i]!)) {
        moved = true;
        m.set(e);
        break;
      }
    }
    if (t.geometry !== geometry || t.position !== position ||
        (position !== null && t.positionVersion !== (position as THREE.BufferAttribute).version)) {
      moved = true;
      t.geometry = geometry;
      t.position = position;
      t.positionVersion = position ? (position as THREE.BufferAttribute).version : -1;
    }
    // An instanced mesh's bounds are its instances', which are bounded every
    // frame as the fit always did: matrices written without a version bump
    // still move it.
    if (instanced) {
      const inst = mesh as THREE.InstancedMesh;
      const version = inst.instanceMatrix.version;
      if (version !== t.instanceVersion) {
        moved = true;
        t.instanceVersion = version;
      }
      inst.computeBoundingBox();
      if (!fresh && !inst.boundingBox!.equals(t.local)) moved = true;
      t.local.copy(inst.boundingBox!);
    }
    // Gone from view and back is not a move, but it is not known still either.
    const unseen = t.seen !== frame - 1 && !fresh;
    if (moved && !fresh && !unseen && t.still > 0) t.moves++;
    t.seen = frame;
    if (moved || !t.canSettle || fresh || rebased) {
      if (moved || !t.canSettle || fresh) t.still = 0;
      // Instanced and skinned bounds belong to the object, ordinary bounds to
      // its geometry. A skinned mesh is bounded by its bones, never by
      // skinning its vertices (skinnedBounds.ts: that walk was 3.7 ms of the
      // frame).
      const box = this.box;
      if (skinned) {
        skinnedBoundingBox(mesh as THREE.SkinnedMesh, box);
      } else if (instanced) {
        box.copy(t.local);
      } else {
        // Its local bounds as the fit always took them: computed once (an
        // edited position attribute bounds a caster by what it was built as).
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        box.copy(geometry.boundingBox!);
      }
      box.applyMatrix4(mesh.matrixWorld);
      t.box.copy(box);
      t.basis.copy(box).applyMatrix4(this.basis);
    } else {
      if (unseen) t.still = 0;
      else t.still++;
    }
    return t;
  }

  // Drop the records of meshes not seen for a while (a rebuilt level must not
  // keep the old ones).
  private forget(frame: number): void {
    for (const [mesh, t] of this.tracked) if (t.seen < frame - 2 && !t.inStatic) this.tracked.delete(mesh);
  }

  private includeReceiver(box: THREE.Box3): void {
    const { min, max } = box;
    for (let i = 0; i < 8; i++) this.boxPoints[i].set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z);
    this.boxPlanes[0].setComponents(1, 0, 0, -min.x);
    this.boxPlanes[1].setComponents(-1, 0, 0, max.x);
    this.boxPlanes[2].setComponents(0, 1, 0, -min.y);
    this.boxPlanes[3].setComponents(0, -1, 0, max.y);
    this.boxPlanes[4].setComponents(0, 0, 1, -min.z);
    this.boxPlanes[5].setComponents(0, 0, -1, max.z);
    // All vertices of the intersection are clipped endpoints of an edge from
    // either solid. Both directions matter when a giant mesh encloses the view.
    for (const [a, b] of EDGES) {
      this.includeSegment(this.boxPoints[a], this.boxPoints[b], this.view.planes);
      this.includeSegment(this.viewPoints[a], this.viewPoints[b], this.boxPlanes);
    }
  }

  private includeSegment(a: THREE.Vector3, b: THREE.Vector3, planes: THREE.Plane[]): void {
    let lo = 0, hi = 1;
    for (const plane of planes) {
      const da = plane.distanceToPoint(a), db = plane.distanceToPoint(b);
      if (da < 0 && db < 0) return;
      if (da < 0) lo = Math.max(lo, da / (da - db));
      else if (db < 0) hi = Math.min(hi, da / (da - db));
      if (lo > hi) return;
    }
    this.receivers.expandByPoint(this.point.copy(a).lerp(b, lo).applyMatrix4(this.basis));
    this.receivers.expandByPoint(this.point.copy(a).lerp(b, hi).applyMatrix4(this.basis));
  }

  // The sun's shadow pass, split (see the header): `pass` is three's own pass
  // for this light alone, called by the wrapped shadow pass.
  renderShadow(renderer: THREE.WebGLRenderer, sun: THREE.DirectionalLight, pass: () => void): void {
    const map = this.staticMap;
    if (!this.live || !map) {
      pass();
      return;
    }
    if (this.redraw || !map.drawn) {
      this.drawStatic(sun, map, pass);
      this.redraw = false;
    }
    // The live pass: only what the static map does not hold.
    const members = map.members;
    for (const member of members) member.mesh.castShadow = false;
    try {
      pass();
    } finally {
      for (const member of members) member.mesh.castShadow = member.castShadow;
    }
    composite(renderer, sun, map.target.depthTexture!, this.offsetX, this.offsetY);
  }

  private drawStatic(sun: THREE.DirectionalLight, map: StaticMap, pass: () => void): void {
    const shadow = sun.shadow;
    const camera = shadow.camera;
    const keepMap = shadow.map;
    const keepX = shadow.mapSize.x, keepY = shadow.mapSize.y;
    const keepLeft = camera.left, keepRight = camera.right, keepTop = camera.top, keepBottom = camera.bottom;
    const keepPosition = this.point.copy(sun.position);
    const keepX0 = keepPosition.x, keepY0 = keepPosition.y, keepZ0 = keepPosition.z;
    // Every drawn caster that is not a member is left out of the static map.
    const others: THREE.Mesh[] = [];
    for (const caster of this.casters) {
      if (caster.inStatic || !caster.mesh.castShadow) continue;
      caster.mesh.castShadow = false;
      others.push(caster.mesh);
    }
    try {
      shadow.map = map.target;
      shadow.mapSize.set(map.texelsX, map.texelsY);
      camera.left = -map.width / 2;
      camera.right = map.width / 2;
      camera.bottom = -map.height / 2;
      camera.top = map.height / 2;
      camera.updateProjectionMatrix();
      sun.position.set(map.cx, map.cy, map.lightZ).applyMatrix4(this.rotation);
      sun.target.position.copy(sun.position).sub(this.direction);
      sun.updateMatrixWorld();
      sun.target.updateMatrixWorld();
      pass();
      map.drawn = true;
    } finally {
      for (const mesh of others) mesh.castShadow = true;
      shadow.map = keepMap;
      shadow.mapSize.set(keepX, keepY);
      camera.left = keepLeft;
      camera.right = keepRight;
      camera.top = keepTop;
      camera.bottom = keepBottom;
      camera.updateProjectionMatrix();
      sun.position.set(keepX0, keepY0, keepZ0);
      sun.target.position.copy(sun.position).sub(this.direction);
      sun.updateMatrixWorld();
      sun.target.updateMatrixWorld();
    }
  }

  // What the last fit decided about the static map, for `cli render3d`.
  staticState(): {
    live: boolean; redraw: boolean; members: readonly THREE.Mesh[];
    offsetX: number; offsetY: number; lightZ: number; far: number;
    map: { cx: number; cy: number; width: number; height: number; texelsX: number; texelsY: number } | null;
  } {
    const map = this.staticMap;
    return {
      live: this.live,
      redraw: this.redraw,
      members: map ? map.members.map((m) => m.mesh) : [],
      offsetX: this.offsetX,
      offsetY: this.offsetY,
      lightZ: map?.lightZ ?? NaN,
      far: map?.far ?? NaN,
      map: map ? { cx: map.cx, cy: map.cy, width: map.width, height: map.height, texelsX: map.texelsX, texelsY: map.texelsY } : null,
    };
  }

  // The shadow pass drew the static map (`renderShadow`); for `cli render3d`,
  // which has no renderer to draw it with.
  markDrawn(): void {
    if (this.staticMap) this.staticMap.drawn = true;
    this.redraw = false;
  }

  dispose(): void {
    this.dropStaticMap();
    this.tracked.clear();
  }
}

// Lay the static map's depth into the live map: the nearer of the two at each
// texel, the static texel `offset` texels from the live one.
let compositeQuad: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial> | null = null;
const compositeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
const compositeScene = new THREE.Scene();
function composite(renderer: THREE.WebGLRenderer, sun: THREE.DirectionalLight, depth: THREE.DepthTexture, offsetX: number, offsetY: number): void {
  const live = sun.shadow.map;
  if (!live) return;
  if (!compositeQuad) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      uniforms: { staticDepth: { value: null }, offset: { value: new THREE.Vector2() } },
      vertexShader: /* glsl */ `
        in vec3 position;
        void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
      fragmentShader: /* glsl */ `
        precision highp float;
        precision highp sampler2D;
        uniform sampler2D staticDepth;
        uniform vec2 offset;
        out vec4 colour;
        void main() {
          gl_FragDepth = texelFetch(staticDepth, ivec2(gl_FragCoord.xy) + ivec2(offset), 0).r;
          colour = vec4(1.0);
        }`,
      depthTest: true,
      depthWrite: true,
      depthFunc: THREE.LessEqualDepth,
      colorWrite: false,
      blending: THREE.NoBlending,
      toneMapped: false,
    });
    compositeQuad = new THREE.Mesh(geometry, material);
    compositeQuad.frustumCulled = false;
    compositeScene.add(compositeQuad);
  }
  const material = compositeQuad.material;
  material.uniforms["staticDepth"]!.value = depth;
  (material.uniforms["offset"]!.value as THREE.Vector2).set(offsetX, offsetY);
  const target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  const autoClear = renderer.autoClear;
  const autoReset = renderer.info.autoReset;
  renderer.setRenderTarget(live as THREE.WebGLRenderTarget);
  // Through three's own `render`, nested in the frame's, and not straight to
  // `renderBufferDirect`: only `render` uploads a geometry's buffers
  // (`WebGLObjects.update`), and a quad drawn straight from an attribute that
  // was never uploaded draws nothing - which the composite did, unnoticed,
  // from 30baed4 until 2026-12-04 (every static caster's shadow gone once it
  // settled: BALL's cave lit bright in the editor's ▶ Test). Not cleared
  // first: it draws over the live pass, and it leaves the frame's draw counts
  // (`renderer.info`, the perf HUD's) as they were.
  renderer.autoClear = false;
  renderer.info.autoReset = false;
  try {
    renderer.render(compositeScene, compositeCamera);
  } finally {
    renderer.autoClear = autoClear;
    renderer.info.autoReset = autoReset;
    renderer.setRenderTarget(target, face, mip);
  }
}

// Wrap three's shadow pass so a sun whose fit has a static map
// (`useStaticMap`) is drawn through it (see the header). Idempotent.
export function installStaticSunShadow(renderer: THREE.WebGLRenderer): void {
  const shadowMap = renderer.shadowMap as THREE.WebGLShadowMap & { staticSun?: true };
  if (shadowMap.staticSun) return;
  shadowMap.staticSun = true;
  const render = shadowMap.render.bind(shadowMap);
  const single: THREE.Light[] = [];
  const others: THREE.Light[] = [];
  shadowMap.render = (lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera): void => {
    if (!shadowMap.enabled || (!shadowMap.autoUpdate && !shadowMap.needsUpdate)) return;
    let sun: THREE.DirectionalLight | null = null;
    for (const light of lights) if (fitOf.has(light)) sun = light as THREE.DirectionalLight;
    if (!sun) {
      render(lights, scene, camera);
      return;
    }
    const needsUpdate = shadowMap.needsUpdate;
    others.length = 0;
    for (const light of lights) if (light !== sun) others.push(light);
    if (others.length) render(others, scene, camera);
    const found = sun;
    fitOf.get(found)!.renderShadow(renderer, found, () => {
      single[0] = found;
      shadowMap.needsUpdate = needsUpdate;
      render(single, scene, camera);
    });
    shadowMap.needsUpdate = false;
  };
}
