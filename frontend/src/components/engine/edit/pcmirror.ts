// A PlayCanvas snapshot as a three.js tree, for the editor to hold.
//
// The mirror is faithful where it matters to editing — every entity is a node with the same name,
// transform and children, every mesh has the same vertices — and approximate where it cannot be:
// a PlayCanvas StandardMaterial becomes a MeshStandardMaterial with the same colour, metalness,
// roughness and emissive, which is close but not the game's own render. The Asset tab still shows
// PlayCanvas drawing it; this tab is for changing it.
//
// Two shapes are chosen for the outliner's sake. An entity that holds ONE mesh at its own node
// becomes a Mesh, so the entity is what gets picked. An entity that is only a light, or only a
// camera, becomes that light or camera, so the panels find it. Everything else is a Group.

import type { PcSnapEntity, PcSnapMesh, PcSnapshot } from "./ops";

const IDENT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const isIdentity = (m?: number[]) => !m || m.every((v, i) => Math.abs(v - IDENT[i]) < 1e-9);

function colour(T: any, c: [number, number, number]): any {
  const col = new T.Color();
  // PlayCanvas colours are the sRGB numbers a person typed; three wants to know that.
  if (T.SRGBColorSpace && col.setRGB.length >= 4) col.setRGB(c[0], c[1], c[2], T.SRGBColorSpace);
  else col.setRGB(c[0], c[1], c[2]);
  return col;
}

function material(T: any, m: PcSnapMesh["material"], hasColors: boolean): any {
  const opts: any = { color: colour(T, m.color), side: m.doubleSided ? T.DoubleSide : T.FrontSide, vertexColors: hasColors };
  if (m.transparent) { opts.transparent = true; opts.opacity = m.opacity ?? 1; }
  let mat: any;
  if (m.unlit) mat = new T.MeshBasicMaterial(opts);
  else {
    opts.metalness = Math.min(1, Math.max(0, m.metalness));
    opts.roughness = Math.min(1, Math.max(0, m.roughness));
    if (m.emissive) opts.emissive = colour(T, m.emissive);
    mat = new T.MeshStandardMaterial(opts);
  }
  if (m.map && typeof document !== "undefined" && T.TextureLoader) {
    try {
      const tex = new T.TextureLoader().load(m.map);
      if (T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
      tex.flipY = false;
      mat.map = tex;
      mat.needsUpdate = true;
    } catch { /* a texture that will not decode is a flat colour */ }
  }
  if (m.name) mat.name = m.name;
  return mat;
}

function geometry(T: any, m: PcSnapMesh): any {
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(m.positions, 3));
  if (m.normals) g.setAttribute("normal", new T.Float32BufferAttribute(m.normals, 3));
  if (m.uvs) g.setAttribute("uv", new T.Float32BufferAttribute(m.uvs, 2));
  if (m.colors) {
    const per = Math.round(m.colors.length / (m.positions.length / 3));
    if (per === 3 || per === 4) g.setAttribute("color", new T.Float32BufferAttribute(m.colors, per));
  }
  if (m.indices) g.setIndex(m.indices);
  if (!m.normals) g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

function mesh(T: any, m: PcSnapMesh): any {
  const me = new T.Mesh(geometry(T, m), material(T, m.material, !!m.colors));
  if (m.local && !isIdentity(m.local)) {
    me.matrix.fromArray(m.local);
    me.matrix.decompose(me.position, me.quaternion, me.scale);
  }
  return me;
}

function light(T: any, l: NonNullable<PcSnapEntity["light"]>): any {
  const c = colour(T, l.color);
  let out: any;
  if (l.type === "point") out = new T.PointLight(c, l.intensity, l.range);
  else if (l.type === "spot") {
    const outer = (l.outer * Math.PI) / 180;
    out = new T.SpotLight(c, l.intensity, l.range, outer, l.outer > 0 ? Math.min(1, Math.max(0, 1 - l.inner / l.outer)) : 0);
  } else out = new T.DirectionalLight(c, l.intensity);
  out.castShadow = l.shadows;
  if (out.target) {
    // PlayCanvas shines down the entity's -Y; three shines at a target, so hang one there.
    out.target.position.set(0, -1, 0);
    out.target.name = "";
    out.add(out.target);
  }
  return out;
}

function camera(T: any, c: NonNullable<PcSnapEntity["camera"]>, aspect: number): any {
  if (c.ortho) {
    const h = c.orthoHeight;
    return new T.OrthographicCamera(-h * aspect, h * aspect, h, -h, c.near, c.far);
  }
  return new T.PerspectiveCamera(c.fov, aspect, c.near, c.far);
}

function node(T: any, e: PcSnapEntity, aspect: number): any {
  const meshes = e.meshes || [];
  let n: any;
  const onlyLight = e.light && !meshes.length && !e.camera;
  const onlyCamera = e.camera && !meshes.length && !e.light;
  if (meshes.length === 1 && !e.light && !e.camera && isIdentity(meshes[0].local)) n = mesh(T, meshes[0]);
  else if (onlyLight) n = light(T, e.light!);
  else if (onlyCamera) n = camera(T, e.camera!, aspect);
  else {
    n = new T.Group();
    meshes.forEach((m, i) => { const me = mesh(T, m); me.name = meshes.length > 1 ? e.name + "#" + i : ""; n.add(me); });
    if (e.light) n.add(light(T, e.light));
    if (e.camera) n.add(camera(T, e.camera, aspect));
  }
  n.name = e.name;
  n.position.set(e.pos[0], e.pos[1], e.pos[2]);
  n.quaternion.set(e.rot[0], e.rot[1], e.rot[2], e.rot[3]);
  n.scale.set(e.scale[0], e.scale[1], e.scale[2]);
  n.visible = e.enabled;
  n.userData.playcanvas = true;
  for (const k of e.children) n.add(node(T, k, aspect));
  return n;
}

export interface PcMirror {
  root: any;
  world: { background: any; fog: any; environment: any } | null;
}

export function buildPcMirror(T: any, snap: PcSnapshot, opts: { aspect?: number } = {}): PcMirror {
  const aspect = opts.aspect || 16 / 9;
  const root = node(T, snap.root, aspect);
  const w = snap.world;
  if (w?.ambient) {
    const amb = new T.AmbientLight(colour(T, w.ambient), 1);
    amb.name = "ambient";
    root.add(amb);
  }
  let world: PcMirror["world"] = null;
  if (w && (w.background || w.fog)) {
    world = { background: w.background ? colour(T, w.background) : null, fog: null, environment: null };
    if (w.fog) {
      const fc = colour(T, w.fog.color);
      world.fog = w.fog.type === "exp2" ? new T.FogExp2(fc, w.fog.density ?? 0.02) : new T.Fog(fc, w.fog.start ?? 1, w.fog.end ?? 100);
    }
  }
  return { root, world };
}
