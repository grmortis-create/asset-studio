// The editable viewport: a lit studio you can fly around, select in, transform in, rig and pose.
//
// It is deliberately the SAME studio the forge photographs — the same three-point rig, the same
// environment, the same field of view and the same framing pass. If the window lit the asset even
// slightly differently from the sheet, then every judgement made here would have to be re-made
// there, and the editor would be a second opinion rather than the same one held closer.
//
// Three.js only, and it says so rather than half-working. PlayCanvas has no scene graph shaped
// like this one and no material model that survives the overlay passes; a second implementation
// would be a different editor wearing the same buttons.

import { buildFrom, importAny, openAsset, toObject, type AssetRef, type OpenResult } from "./assetOpen";
import { evalClip, type Clip, type Edits, type Mod, type PartOverride, type V3, type WorldOverride } from "./kit";
import { applyEdits, applyPlaced, makeOps, placedIdOf, sceneReport, stableKeys, type Defects, type Ops, type PcSnapshot, type SceneReport } from "./ops";
import { buildPcMirror } from "./pcmirror";
import { cameraOutline, extraIcon, extraKind, lightOutline, type ExtraKind } from "./overlay";
import {
  THEME, drop, facesMaterial, makeGrid, matcapMaterial, normalLines, normalsMaterial,
  outlineMaterial, silhouetteMaterial, solidColorMaterial, wireMaterial, type Grid,
} from "./overlay";
import { Gizmo, project, type Axis, type DragDelta, type GizmoMode } from "./gizmo";
import { applyPose, bindParts, bindSkin, buildRig, highlightBone, solveChain, unbind, type Rig, type WeightMethod } from "./rig";

export type Shading = "wire" | "solid" | "material" | "rendered";
export type SolidLight = "studio" | "matcap" | "flat";
/** Where Solid gets its colour, which in Blender is a separate axis from the lighting.
 *  "material" keeps each part's own base colour and colour map; "single" is the one grey. */
export type SolidColor = "material" | "single";
export type Mode = "object" | "pose";

export interface Overlays {
  grid: boolean;
  axes: boolean;
  outline: boolean;
  wireframe: boolean;
  faces: boolean;
  normals: boolean;
  origins: boolean;
  bones: boolean;
  bonesInFront: boolean;
  sizes: boolean;
  xray: boolean;
  /** Lights and cameras drawn as icons, so a thing with no surface can still be seen and picked. */
  extras: boolean;
}

/** The viewport's share of the Studio engine settings. Every field is optional; the defaults are
 *  what the editor did before there were settings. */
export interface WorldOptions {
  /** Device pixels per CSS pixel, at most. 0 or missing: the old cap of 2. */
  pixelRatio?: number;
  shadows?: boolean;
  fov?: number;
  orbitSpeed?: number;
  zoomSpeed?: number;
  invertOrbit?: boolean;
}

export const DEFAULT_OVERLAYS: Overlays = {
  grid: true, axes: true, outline: true, wireframe: false, faces: false,
  normals: false, origins: false, bones: true, bonesInFront: true, sizes: false, xray: false, extras: true,
};

export interface PartInfo {
  key: string;
  name: string;
  type: string;
  depth: number;
  parent: string;
  meshes: number;
  triangles: number;
  visible: boolean;
  /** Longest on-screen edge of the bounding box, in real pixels. The forge's "too small to
   *  judge" number, live: under about 24 px nothing about a part can honestly be assessed. */
  px: number;
  /** Where to hang a label, in CSS pixels. */
  at: { x: number; y: number; behind: boolean };
}

export interface Stats {
  objects: number;
  meshes: number;
  triangles: number;
  materials: number;
  drawCalls: number;
  bbox: V3 | null;
  fps: number;
}

const FOV = 38;
const VIEWS: Record<string, V3> = {
  front: [0, 0, 1], back: [0, 0, -1], right: [1, 0, 0], left: [-1, 0, 0],
  top: [0, 1, 0], bottom: [0, -1, 0], "3q": [1.1, 0.75, 1.35], low: [0.9, 0.18, 1.3],
};

// ------------------------------------------------------------------ navigation
//
// Blender's keymap, because that is the one the user asked for and the one their hands already
// know: middle drag orbits, shift-middle pans, the wheel dollies. Alt+left is offered beside it
// so a trackpad or a two-button mouse is not locked out.

export class Nav {
  target: any;
  theta = 0.85;
  phi = 1.12;
  dist = 5;
  ortho = false;
  /** Set while a numpad view is being held, so the axis widget can show which one. */
  axisView = "";
  /** The key of a scene camera the viewport is looking through, or "". Any navigation leaves
   *  it, which is Blender's behaviour: orbit out of the camera and you are back in your own view. */
  through = "";
  /** Field of view and pointer speeds, from the Studio engine settings. These are the defaults. */
  fov = FOV;
  orbitSpeed = 1;
  zoomSpeed = 1;
  invertOrbit = false;
  private drag: { mode: "orbit" | "pan" | "dolly"; x: number; y: number } | null = null;

  constructor(private T: any, private onChange: () => void) {
    this.target = new T.Vector3();
  }

  down(e: PointerEvent, allowLeftOrbit: boolean): boolean {
    const pan = e.button === 1 && e.shiftKey;
    const dolly = e.button === 1 && e.ctrlKey;
    const orbit = e.button === 1 || (allowLeftOrbit && e.button === 0 && e.altKey);
    if (!orbit && !pan && !dolly) return false;
    this.drag = { mode: pan ? "pan" : dolly ? "dolly" : "orbit", x: e.clientX, y: e.clientY };
    return true;
  }

  move(e: PointerEvent, height: number): boolean {
    if (!this.drag) return false;
    const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
    this.drag.x = e.clientX; this.drag.y = e.clientY;
    if (this.drag.mode === "orbit") this.orbit(dx, dy);
    else if (this.drag.mode === "pan") this.pan(dx, dy, height);
    else this.zoom(dy * 4);
    return true;
  }

  up() { this.drag = null; }
  get dragging() { return !!this.drag; }

  /** Turntable orbit, in pixels of pointer travel. The viewport and the navigation gizmo both
   *  call this, so a drag on either turns the world the same way. */
  orbit(dx: number, dy: number) {
    const k = 0.008 * this.orbitSpeed * (this.invertOrbit ? -1 : 1);
    this.theta -= dx * k;
    this.phi = Math.min(Math.PI - 0.015, Math.max(0.015, this.phi - dy * k));
    this.axisView = "";
    this.through = "";
    this.onChange();
  }

  zoom(deltaY: number) {
    // Multiplicative, so one wheel step is the same fraction of the distance at any scale — the
    // difference between reaching a claw in three steps and in thirty.
    this.dist = Math.max(1e-5, Math.min(1e7, this.dist * Math.exp(deltaY * 0.0012 * this.zoomSpeed)));
    this.through = "";
    this.onChange();
  }

  pan(dx: number, dy: number, height: number) {
    const T = this.T;
    const per = (2 * this.dist * Math.tan((this.fov * Math.PI) / 360)) / Math.max(1, height);
    const p = this.position();
    const f = this.target.clone().sub(p).normalize();
    const r = f.clone().cross(new T.Vector3(0, 1, 0)).normalize();
    const u = r.clone().cross(f).normalize();
    this.target.add(r.multiplyScalar(-dx * per)).add(u.multiplyScalar(dy * per));
    this.through = "";
    this.onChange();
  }

  position(): any {
    const s = Math.sin(this.phi);
    return new this.T.Vector3(
      this.target.x + this.dist * s * Math.sin(this.theta),
      this.target.y + this.dist * Math.cos(this.phi),
      this.target.z + this.dist * s * Math.cos(this.theta),
    );
  }

  look(dir: V3, name = "") {
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const d = [dir[0] / len, dir[1] / len, dir[2] / len];
    this.phi = Math.acos(Math.min(1, Math.max(-1, d[1])));
    // Straight down or up has no azimuth; keep the one we had so the view does not spin.
    if (Math.abs(d[1]) < 0.999) this.theta = Math.atan2(d[0], d[2]);
    this.axisView = name;
    this.through = "";
    this.onChange();
  }

  /** Blender's numpad 4/6/8/2: fifteen degrees at a time. */
  nudge(dTheta: number, dPhi: number) {
    this.theta += dTheta;
    this.phi = Math.min(Math.PI - 0.015, Math.max(0.015, this.phi + dPhi));
    this.axisView = "";
    this.through = "";
    this.onChange();
  }

  /** Park the orbit where a camera is, so leaving its view continues from its viewpoint rather
   *  than snapping back to wherever the orbit was before. */
  adopt(position: any, forward: any) {
    const f = forward.clone().normalize();
    this.target.copy(position).add(f.multiplyScalar(this.dist));
    this.phi = Math.acos(Math.min(1, Math.max(-1, -f.y / (f.length() || 1))));
    const d = position.clone().sub(this.target);
    if (Math.hypot(d.x, d.z) > 1e-6) this.theta = Math.atan2(d.x, d.z);
    this.phi = Math.acos(Math.min(1, Math.max(-1, d.y / (d.length() || 1))));
  }

  frame(center: any, radius: number, margin = 1.4) {
    this.target.copy(center);
    this.dist = Math.max(1e-4, (radius / Math.tan((this.fov * Math.PI) / 360)) * margin);
    this.onChange();
  }
}

// ------------------------------------------------------------------ the world
export interface WorldEvents {
  onSelect(keys: string[], active: string): void;
  onEdit(kind: "part" | "pose", key: string, value: any): void;
  onNav(): void;
  /** The scene gained or lost an object. Not a transform — those already arrive as edits — but a
   *  change to WHAT IS THERE, which the sidecar and the outliner both have to hear about. */
  onScene?(): void;
}

const r4 = (n: number) => Math.round(n * 10000) / 10000;

export class EditWorld {
  readonly T: any;
  readonly canvas: HTMLCanvasElement;
  readonly nav: Nav;
  readonly gizmo: Gizmo;
  /** The same operations an agent gets in its own code, so the editor and the asset agree. */
  readonly ops: Ops;

  scene: any;
  subject: any;
  gizmoScene: any;
  rig: Rig | null = null;

  // Material preview, not Blender's Solid. Blender opens on Solid because a production scene is
  // too heavy to shade while you work; these assets are small, and their colour IS the design, so
  // opening grey hides most of what there is to look at.
  shading: Shading = "material";
  solidLight: SolidLight = "studio";
  solidColor: SolidColor = "material";
  /** One Solid stand-in per real material, kept so a subject of 86 meshes over 13 materials
   *  builds 13 of them once instead of 86 every frame. Cleared when the subject is replaced. */
  private solidMats = new Map<any, { lit?: any; flat?: any; line?: any; points?: any }>();
  overlays: Overlays = { ...DEFAULT_OVERLAYS };
  mode: Mode = "object";
  selection = new Set<string>();
  active = "";
  boneSelection = new Set<string>();
  activeBone = "";
  /** Frame the animation is parked on, so a rebuild lands back where the user was. */
  frame = 0;
  clip: Clip | null = null;

  /** Use the asset's own lights and world instead of the studio's, when it has them. Blender's
   *  "Scene Lights" and "Scene World" toggles, and on by default for the same reason: a scene
   *  photographed under a rig it never asked for is not the scene. */
  sceneLights = true;
  sceneWorld = true;

  private renderer: any;
  private persp: any;
  private orthoCam: any;
  private lights: any;
  private grid: Grid;
  /** Icons for lights and cameras, in the scene but outside the subject so no op ever merges them. */
  private extras: any;
  private extraItems: Array<{ key: string; obj: any; sprite: any; lines: any | null }> = [];
  private assetLights: any[] = [];
  private assetWorld: { background: any; fog: any; environment: any } | null = null;
  private studioWorld: { background: any; fog: any; environment: any } | null = null;
  private viewCam: any = null;
  private frameRect: { x: number; y: number; w: number; h: number } | null = null;
  /** The saved world edit, previewed on top of the asset's own. */
  worldEdit: WorldOverride | null = null;
  /** Inverse kinematics reach in pose mode: how many bones above the selected one may follow a
   *  drag of its tip. 0 is off, and the move gizmo then does nothing to a bone, as before. */
  ikDepth = 0;
  private worldCache = { bgHex: "", bg: null as any, fogKey: "", fog: null as any };
  private ikChain: string[] = [];
  private ikTail0: any = null;
  private poseStart: Record<string, V3> | null = null;
  /** A mirror of a running game. Keys are then taken from the game's own Scene, not from the
   *  editor's holder around it, so a key written here is the key `applyEdits` finds in the game. */
  isLive = false;

  /** The object whose children own the keys: the game's own root when live (a three Scene, or
   *  the mirror of a PlayCanvas root), else the holder. */
  keyRoot(): any {
    const kids = this.subject.children;
    return this.isLive && kids.length === 1 ? kids[0] : this.subject;
  }

  /**
   * A PlayCanvas asset or game, mirrored: the snapshot comes from `pcSnapshot` — run in the
   * Studio's own hidden app for a file, or inside the game's page for a live game — and becomes
   * a three tree here. Everything the editor does then works on the mirror, and the sidecar it
   * writes is applied to the real entities by `pcApply`, keyed the same way.
   */
  loadPcSnapshot(snap: PcSnapshot): { error: string } {
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    this.clearRig();
    this.beforeBuild();
    try {
      const m = buildPcMirror(this.T, snap, { aspect: this.size.w / Math.max(1, this.size.h) });
      this.subject.add(m.root);
      this.afterBuild(m.root);
      if (m.world) this.assetWorld = m.world;
      return { error: "" };
    } catch (e: any) {
      this.afterBuild(null);
      return { error: String(e?.message || e).slice(0, 800) };
    }
  }

  /** The world position of a bone's tail: where inverse kinematics takes hold. */
  private boneTail(b: any): any {
    const T = this.T;
    const spec = this.rig?.specs.find((s) => s.name === b.name);
    const len = spec ? Math.hypot(spec.tail[0] - spec.head[0], spec.tail[1] - spec.head[1], spec.tail[2] - spec.head[2]) : 1;
    b.updateWorldMatrix(true, false);
    return b.localToWorld(new T.Vector3(0, len, 0));
  }
  private normalsObj: any = null;
  private originsObj: any = null;
  private mats: Record<string, any> = {};
  private keys = new Map<any, string>();
  private objs = new Map<string, any>();
  private baseXf = new Map<string, { pos: V3; rot: V3; scale: V3 }>();
  private ray: any;
  private size = { w: 1, h: 1 };
  private ev: WorldEvents;
  private frameTimes: number[] = [];
  private lastRender = 0;
  private drag0: Map<string, { pos: V3; rot: V3; scale: V3 }> | null = null;
  private pose0: Record<string, V3> | null = null;

  private opts: WorldOptions = {};

  constructor(T: any, canvas: HTMLCanvasElement, background: string, ev: WorldEvents, opts: WorldOptions = {}) {
    this.T = T;
    this.canvas = canvas;
    this.ev = ev;
    this.opts = { ...opts };
    this.ops = makeOps(T);
    this.ray = new T.Raycaster();

    const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: false, stencil: false });
    renderer.setPixelRatio(this.pixelRatio());
    if (renderer.outputColorSpace !== undefined && T.SRGBColorSpace) renderer.outputColorSpace = T.SRGBColorSpace;
    // Shadows are on (unless the settings say otherwise) so a scene that asks for them gets them.
    // The studio rig casts none, so an asset that never mentions shadows renders exactly as it did.
    if (renderer.shadowMap) { renderer.shadowMap.enabled = opts.shadows !== false; if (T.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = T.PCFSoftShadowMap; }
    this.renderer = renderer;

    const scene = new T.Scene();
    scene.background = new T.Color(background);
    this.scene = scene;

    this.persp = new T.PerspectiveCamera(opts.fov || FOV, 1, 0.01, 20000);
    this.orthoCam = new T.OrthographicCamera(-1, 1, 1, -1, -10000, 20000);

    // The forge rig, member for member. Changing a light here would silently invalidate every
    // comparison between this window and a contact sheet.
    const lights = new T.Group();
    lights.name = "__lights";
    const key = new T.DirectionalLight(0xffffff, 2.6); key.position.set(3, 5, 4);
    const fill = new T.DirectionalLight(0xbcd0ff, 0.9); fill.position.set(-4, 1.5, 3);
    const rim = new T.DirectionalLight(0xffe6c0, 1.6); rim.position.set(-2, 3, -5);
    const amb = new T.HemisphereLight(0xa8c4ff, 0x40332a, 0.7);
    lights.add(key, fill, rim, amb);
    scene.add(lights);
    this.lights = lights;
    try {
      const pm = new T.PMREMGenerator(renderer);
      const eq = new T.CanvasTexture(envCanvas());
      eq.mapping = T.EquirectangularReflectionMapping;
      scene.environment = pm.fromEquirectangular(eq).texture;
      eq.dispose();
      pm.dispose();
    } catch { /* an engine without PMREM still gets the three-point rig */ }

    this.subject = new T.Group();
    this.subject.name = "forge-subject";
    scene.add(this.subject);
    this.studioWorld = { background: scene.background, fog: scene.fog, environment: scene.environment };

    this.extras = new T.Group();
    this.extras.name = "__extras";
    scene.add(this.extras);

    this.grid = makeGrid(T);
    scene.add(this.grid.mesh);

    this.mats = {
      wire: wireMaterial(T),
      wireOverlay: wireMaterial(T, 0x0c1016, 0.28),
      faces: transparentFaces(T),
      normals: normalsMaterial(T),
      matcap: matcapMaterial(T),
      flat: silhouetteMaterial(T, 0x9aa6b8),
      solid: new T.MeshStandardMaterial({ color: 0xb9c3d0, roughness: 0.62, metalness: 0.02 }),
      outline: outlineMaterial(T, THEME.select),
      outlineActive: outlineMaterial(T, THEME.active),
    };

    this.nav = new Nav(T, () => { this.syncCamera(); this.ev.onNav(); });
    this.tuneNav(opts);
    this.gizmoScene = new T.Scene();
    this.gizmo = new Gizmo(T, {
      onChange: (d) => this.previewDelta(d),
      onCommit: (d) => this.commitDelta(d),
      onCancel: () => this.revertDelta(),
      snapStep: () => this.grid.cell / 10,
    });
    this.gizmoScene.add(this.gizmo.root);
    this.syncCamera();
  }

  // ------------------------------------------------------------------ camera
  get camera(): any { return this.nav.through && this.viewCam ? this.viewCam : this.nav.ortho ? this.orthoCam : this.persp; }

  /** The scene's own cameras, by key, in the order the code made them. */
  cameras(): string[] {
    const out: string[] = [];
    for (const [k, o] of this.objs) if (o.isCamera) out.push(k);
    return out;
  }

  /** Look through a scene camera (numpad 0). With no key: the selected camera, else the first.
   *  A second call on the same camera leaves it, which is how the key toggles. */
  lookThrough(key = ""): boolean {
    let k = key;
    if (!k) {
      const cams = this.cameras();
      if (!cams.length) return false;
      k = cams.find((c) => this.selection.has(c)) || cams[0];
    }
    if (this.nav.through === k) { this.leaveCamera(); return false; }
    const cam = this.objs.get(k);
    if (!cam?.isCamera) return false;
    this.nav.through = k;
    this.syncCamera();
    this.ev.onNav();
    return true;
  }

  /** Look through the camera a mirrored game brought with it (marked by the snapshot), if any.
   *  Stays put when already looking through it, so a refresh does not toggle out. */
  lookThroughGameCamera(): boolean {
    for (const [k, o] of this.objs) {
      if (o?.isCamera && o.userData?.studioGameCamera) {
        if (this.nav.through === k) return true;
        return this.lookThrough(k);
      }
    }
    return false;
  }

  leaveCamera() {
    const cam = this.nav.through ? this.objs.get(this.nav.through) : null;
    if (cam) {
      // Continue from where the camera was, not from where the orbit was parked before.
      const T = this.T;
      cam.updateWorldMatrix(true, false);
      const p = cam.getWorldPosition(new T.Vector3());
      const f = cam.getWorldDirection(new T.Vector3());
      this.nav.adopt(p, f);
    }
    this.nav.through = "";
    this.syncCamera();
    this.ev.onNav();
  }

  /** Where the camera's frame sits in the viewport while looking through it, in CSS pixels, so
   *  the shell can darken everything outside it — Blender's passepartout. Null otherwise. */
  cameraFrame(): { x: number; y: number; w: number; h: number; name: string } | null {
    if (!this.nav.through || !this.frameRect) return null;
    const cam = this.objs.get(this.nav.through);
    return { ...this.frameRect, name: cam?.name || this.nav.through };
  }
  /** One square of the floor, in world units. It changes as you zoom, so the readout has to
   *  come from the grid rather than be assumed. */
  get gridCell(): number { return this.grid.cell; }

  resize(w: number, h: number) {
    this.size = { w: Math.max(1, w), h: Math.max(1, h) };
    this.renderer.setPixelRatio(this.pixelRatio());
    this.renderer.setSize(this.size.w, this.size.h, false);
    this.syncCamera();
  }

  /** The Studio engine settings applied to a running world: pixel ratio, shadows, field of view
   *  and pointer speeds. Called when the person changes a setting while the editor is open. */
  applyOptions(o: WorldOptions) {
    this.opts = { ...this.opts, ...o };
    this.tuneNav(this.opts);
    this.persp.fov = this.opts.fov || FOV;
    this.persp.updateProjectionMatrix();
    if (this.renderer.shadowMap) {
      const on = this.opts.shadows !== false;
      if (this.renderer.shadowMap.enabled !== on) {
        this.renderer.shadowMap.enabled = on;
        // A material compiled without shadows stays that way until it is told otherwise.
        this.scene.traverse((m: any) => {
          const mats = m.material ? (Array.isArray(m.material) ? m.material : [m.material]) : [];
          for (const mt of mats) mt.needsUpdate = true;
        });
      }
    }
    this.resize(this.size.w, this.size.h);
  }

  private tuneNav(o: WorldOptions) {
    this.nav.fov = o.fov || FOV;
    this.nav.orbitSpeed = o.orbitSpeed || 1;
    this.nav.zoomSpeed = o.zoomSpeed || 1;
    this.nav.invertOrbit = !!o.invertOrbit;
  }

  private pixelRatio(): number {
    const device = window.devicePixelRatio || 1;
    const cap = this.opts.pixelRatio === 0 ? device : (this.opts.pixelRatio || 2);
    return Math.min(cap, device);
  }

  syncCamera() {
    const T = this.T;
    if (this.nav.through) {
      if (this.syncThrough()) return;
      this.nav.through = "";
    }
    this.frameRect = null;
    this.viewCam = null;
    const pos = this.nav.position();
    const aspect = this.size.w / this.size.h;
    for (const cam of [this.persp, this.orthoCam]) {
      cam.position.copy(pos);
      cam.up.set(0, 1, 0);
      cam.lookAt(this.nav.target);
    }
    this.persp.aspect = aspect;
    this.persp.near = Math.max(1e-4, this.nav.dist * 0.002);
    this.persp.far = this.nav.dist * 200 + 100;
    this.persp.updateProjectionMatrix();
    // The orthographic frustum is derived from the perspective one at the target, so numpad 5
    // changes the projection without changing what fills the frame.
    const halfH = this.nav.dist * Math.tan((this.nav.fov * Math.PI) / 360);
    this.orthoCam.left = -halfH * aspect;
    this.orthoCam.right = halfH * aspect;
    this.orthoCam.top = halfH;
    this.orthoCam.bottom = -halfH;
    this.orthoCam.near = -this.nav.dist * 100 - 100;
    this.orthoCam.far = this.nav.dist * 200 + 100;
    this.orthoCam.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);
    void T;
  }

  /**
   * The viewport as the scene camera sees it.
   *
   * Not by rendering with that camera: its aspect is the game's, not the viewport's, and picking,
   * labels and the gizmo all project through `this.camera`. Instead the view camera copies its
   * pose, near and far, and takes a field of view widened so that the camera's own frame — fitted
   * inside the viewport, letterboxed — spans exactly the camera's field of view. Everything then
   * projects correctly, and the shell darkens what lies outside the frame.
   */
  private syncThrough(): boolean {
    const T = this.T;
    const cam = this.objs.get(this.nav.through);
    if (!cam?.isCamera) return false;
    cam.updateWorldMatrix(true, false);
    const W = this.size.w, H = this.size.h;
    const camAspect = cam.isOrthographicCamera
      ? (cam.right - cam.left) / ((cam.top - cam.bottom) || 1)
      : (cam.aspect || W / H);
    const fw = Math.min(W, H * camAspect), fh = fw / camAspect;
    this.frameRect = { x: (W - fw) / 2, y: (H - fh) / 2, w: fw, h: fh };
    const pos = new T.Vector3(), quat = new T.Quaternion(), scl = new T.Vector3();
    cam.matrixWorld.decompose(pos, quat, scl);
    const grow = H / fh;   // the viewport shows this much more than the frame, vertically
    if (cam.isOrthographicCamera) {
      const v = this.orthoCam;
      const zoom = cam.zoom || 1;
      const halfH = ((cam.top - cam.bottom) / 2 / zoom) * grow;
      v.position.copy(pos); v.quaternion.copy(quat);
      v.top = halfH; v.bottom = -halfH; v.left = -halfH * (W / H); v.right = halfH * (W / H);
      v.near = cam.near; v.far = cam.far;
      v.updateProjectionMatrix();
      v.updateMatrixWorld(true);
      this.viewCam = v;
    } else {
      const v = this.persp;
      const half = Math.tan(((cam.fov || 50) * Math.PI) / 360) / (cam.zoom || 1);
      v.position.copy(pos); v.quaternion.copy(quat);
      v.fov = (Math.atan(half * grow) * 360) / Math.PI;
      v.aspect = W / H;
      v.near = Math.max(1e-4, cam.near || 0.1); v.far = cam.far || 2000;
      v.updateProjectionMatrix();
      v.updateMatrixWorld(true);
      this.viewCam = v;
    }
    return true;
  }

  setView(name: string) {
    const d = VIEWS[name];
    if (d) this.nav.look(d, name);
  }

  /** Take the angle a forge call rendered from: `az=35,el=12` or `az=35,el=12,zoom=2`.
   *
   *  The forge aims with a direction vector — sin(az)cos(el), sin(el), cos(az)cos(el) — and this
   *  viewport orbits with a polar pair, so the two are the same camera written two ways:
   *  theta IS the azimuth, and phi is a quarter turn minus the elevation. Converting rather than
   *  approximating matters, because the whole point is to stand exactly where the agent stood and
   *  see what it saw before it decided something. */
  aimSpec(spec: string): boolean {
    const t = String(spec || "");
    if (!t.includes("=")) return false;
    let az = NaN, el = 0, zoom = 1;
    for (const kv of t.split(/[,;\s]+/)) {
      const [k, v] = kv.split("=");
      const n = parseFloat(v);
      if (!Number.isFinite(n)) continue;
      const key = (k || "").trim().toLowerCase();
      if (key === "az" || key === "azimuth") az = n;
      else if (key === "el" || key === "elev" || key === "elevation") el = n;
      else if (key === "zoom" || key === "z") zoom = n;
    }
    if (!Number.isFinite(az)) return false;
    const D = Math.PI / 180;
    this.nav.theta = az * D;
    this.nav.phi = Math.min(Math.PI - 0.015, Math.max(0.015, Math.PI / 2 - el * D));
    this.frameAll(1.4 / Math.max(0.2, Math.min(20, zoom)));
    return true;
  }

  frameAll(margin = 1.4) {
    const b = this.boundsOf(this.subject);
    if (!b) return;
    this.nav.frame(b.center, b.radius, margin);
  }

  frameSelected(margin = 1.5) {
    const objs = [...this.selection].map((k) => this.objs.get(k)).filter(Boolean);
    if (!objs.length) return this.frameAll(margin);
    const T = this.T;
    const box = new T.Box3();
    for (const o of objs) box.expandByObject(o);
    if (box.isEmpty()) return this.frameAll(margin);
    const c = box.getCenter(new T.Vector3());
    const r = Math.max(1e-4, box.getSize(new T.Vector3()).length() / 2);
    this.nav.frame(c, r, margin);
  }

  /** Meshes that wrap the whole scene — a skydome, a fog sphere, a giant backdrop. */
  private shells = new Set<any>();

  /** Find the shells of a mirrored game and get them out of the way.
   *
   *  Dino Smash live opened on one white sphere with "82 parts under 24px": the sky dome. Framed
   *  AROUND the dome, the game inside is a dot, and a dome whose sky shader did not survive the
   *  snapshot is drawn as a white ball in front of everything. A shell is kept — listed, pickable,
   *  editable — but drawn from the inside, see-through, and left out of the framing, so what you
   *  see and move is the game. A mesh is a shell when it is far bigger than the typical part and its
   *  box holds the centres of most of the others. */
  tameShells() {
    const T = this.T;
    this.shells.clear();
    const info: { m: any; r: number; box: any }[] = [];
    this.subject.traverse((o: any) => {
      if (!o.isMesh || !o.geometry) return;
      const box = new T.Box3().setFromObject(o);
      if (box.isEmpty()) return;
      const r = box.getSize(new T.Vector3()).length() / 2;
      if (isFinite(r) && r > 0) info.push({ m: o, r, box });
    });
    if (info.length < 4) return;
    const radii = info.map((x) => x.r).sort((a, b) => a - b);
    const median = radii[Math.floor(radii.length / 2)];
    const centres = info.map((x) => x.box.getCenter(new T.Vector3()));
    for (let i = 0; i < info.length; i++) {
      const x = info[i];
      if (x.r < median * 8) continue;
      // A shell wraps in every direction. A flat island the whole game stands on is huge too,
      // and holds every centre, but it is the ground, not the sky: leave it alone.
      const size = x.box.getSize(new T.Vector3());
      const lo = Math.min(size.x, size.y, size.z), hi = Math.max(size.x, size.y, size.z);
      if (hi <= 0 || lo / hi < 0.3) continue;
      let inside = 0;
      for (let j = 0; j < info.length; j++) if (j !== i && x.box.containsPoint(centres[j])) inside++;
      if (inside >= (info.length - 1) * 0.6) this.shells.add(x.m);
    }
    for (const m of this.shells) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mt of mats) {
        if (!mt) continue;
        mt.side = T.BackSide;
        mt.transparent = true;
        mt.opacity = Math.min(mt.opacity ?? 1, 0.35);
        mt.depthWrite = false;
        mt.needsUpdate = true;
      }
      m.userData.__shell = true;
    }
  }

  /** Is this object one of the shells? (The outliner and the stats can say so.) */
  isShell(o: any): boolean { return this.shells.has(o); }

  private boundsOf(o: any): { center: any; radius: number; size: any } | null {
    const T = this.T;
    const box = new T.Box3();
    if (this.shells.size && o === this.subject) {
      // The game, not its sky: every mesh that is not a shell.
      o.traverse((c: any) => { if (c.isMesh && !this.shells.has(c)) box.expandByObject(c); });
      if (box.isEmpty()) box.setFromObject(o);
    } else {
      box.setFromObject(o);
    }
    if (box.isEmpty()) return null;
    const size = box.getSize(new T.Vector3());
    return { center: box.getCenter(new T.Vector3()), radius: Math.max(1e-4, size.length() / 2), size };
  }

  // ------------------------------------------------------------------ running code
  /** The names the recorded code destructures, member for member with the forge's own context.
   *  An asset that runs in a contact sheet has to run here unchanged, or the editor is showing
   *  something the sheet never photographed. */
  /** Where to fetch a glTF loader that shares THIS three. Set by the editor per project. */
  loaderUrl = "";

  /** Where the game's own code can be fetched from, best first — its dev server, then the
   *  workspace's. Set by the editor from the games list, because a workspace with three games has
   *  three servers and only one of them has any given file. */
  bases: string[] = [];
  /** The game folder inside the workspace that owns what is open, e.g. `rot-rush`. */
  assetRoot = "";

  /** One of the game's own assets, in the viewport, as ordinary editable objects. */
  async openRef(ref: AssetRef): Promise<OpenResult> {
    return openAsset({ ...ref, root: ref.root || this.assetRoot }, {
      THREE: this.T, bases: this.bases, device: this.renderer,
      // Through the Studio, which takes the compression out first — so a Draco creature from a
      // PlayCanvas game opens here with no decoder configured anywhere.
      loadModel: (url: string) => this.loadGLB(this.modelUrl ? this.modelUrl(url) : url),
    });
  }

  /** How to turn a project-relative model path into a URL this page can fetch. Set by the editor. */
  modelUrl: ((file: string) => string) | null = null;

  /** A model file, in the viewport, as ordinary editable objects.
   *
   *  The loader is fetched rather than bundled, and bound to the project's own three by the
   *  server, because a second copy of three produces meshes this scene would not recognise —
   *  they would load, and then not render, and nothing would say why. */
  async loadGLB(url: string): Promise<any> {
    const mod: any = await import(/* @vite-ignore */ (this.loaderUrl || "/api/engine/loader"));
    const L = mod.GLTFLoader || mod.default;
    if (!L) throw new Error("the loader did not export GLTFLoader");
    const gltf: any = await new Promise((res, rej) => new L().load(url, res, undefined, rej));
    return gltf?.scene || (gltf?.scenes || [])[0] || null;
  }

  ctx(params: Record<string, any>): Record<string, any> {
    const log: string[] = [];
    return {
      pc: undefined,
      THREE: this.T,
      engine: "three",
      app: null,
      device: this.renderer,
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      root: this.subject,
      params,
      log: (...a: unknown[]) => { try { log.push(a.map(String).join(" ").slice(0, 400)); } catch { /* unprintable */ } },
      // A model file, in scope, for code that wants to place one. Compression is already gone by
      // the time the URL is fetched — the Studio takes it out — so this needs no decoder.
      loadGLB: (url: string) => this.loadGLB(url),
      // The game's own modules, from whichever of its servers has them. A blob module has no
      // origin of its own, so a bare `import('/src/x.ts')` asks the STUDIO for the game's file
      // and gets the Studio's own index.html back.
      importProject: (rel: string) => importAny(rel, this.bases, this.assetRoot),
      // One row of the asset index, built. Everything hard about that lives in assetOpen.ts.
      buildAsset: async (ref: AssetRef) => {
        const r = await this.openRef(ref);
        if (!r.object) {
          throw new Error("nothing was drawn. " + (r.tried.slice(0, 3).join("; ") || "no builder was found"));
        }
        return r.object;
      },
      /** Box descriptors — the shape half this codebase's assets are — as meshes. */
      toObject: (v: any) => toObject(v, this.T).object,
      buildFrom: (m: any, ref: AssetRef, deps: any[] = []) =>
        buildFrom(m, ref, { THREE: this.T, device: this.renderer }, deps),
      clear: () => { for (const c of this.subject.children.slice()) drop(this.subject, c); },
      add: (thing: any) => {
        const many = Array.isArray(thing) ? thing : [thing];
        const loose: any[] = [];
        for (const t of many) {
          if (t == null) continue;
          let o = t;
          if (o.isBufferGeometry) o = new this.T.Mesh(o, this.mats.solid.clone());
          else if (o.isMaterial) o = new this.T.Mesh(new this.T.SphereGeometry(1, 48, 32), o);
          if (o.isObject3D) this.subject.add(o);
          else loose.push(t);
        }
        // WHAT THIS GAME'S ASSETS ACTUALLY ARE. Its props and its creatures are `Prop[]` — plain
        // box descriptors its renderer bakes into merged buckets. Dropping them because they are
        // not meshes threw the asset away and reported success.
        if (loose.length) {
          const got = toObject(loose, this.T);
          if (got.object) this.subject.add(got.object);
        }
        return thing;
      },
      forge: {
        ensure: async () => ({ ok: true, engine: "three", reused: true }),
        clear: () => { for (const c of this.subject.children.slice()) drop(this.subject, c); return true; },
        dispose: () => true,
        view: (name: string) => { this.setView(name); this.frameAll(); return ""; },
        shot: () => this.shot(),
        stats: () => this.stats(),
        ready: () => ({ built: true, engine: "three" }),
      },
      __log: log,
    };
  }

  /** Run an asset. The wrapper is the one the forge builds, so `return`, `await` and `import()`
   *  behave exactly as they did in the page that recorded it. */
  async run(code: string, devUrl: string, params: Record<string, any>):
    Promise<{ value: unknown; error: string; ms: number; log: string[] }> {
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    const body = devUrl ? retargetImports(code, devUrl) : code;
    const src = "export default async function __run(__c) {\n"
      + "const {pc,THREE,engine,app,device,renderer,scene,camera,root,forge,add,clear,log,params,"
      + "loadGLB,importProject,buildAsset,toObject,buildFrom} = __c;\n"
      + "return await (async () => {\n" + body + "\n})();\n}\n";
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const c = this.ctx(params);
    const t0 = performance.now();
    this.beforeBuild();
    try {
      const m = await import(/* @vite-ignore */ url);
      const value = await m.default(c);
      // Some assets build and return rather than calling add(); take whatever came back — and
      // that is as likely to be descriptors as it is to be a mesh.
      if (value && (value as any).isObject3D && !this.subject.children.includes(value)) this.subject.add(value);
      else if (value && !this.subject.children.length) {
        const got = toObject(value, this.T);
        if (got.object) this.subject.add(got.object);
      }
      this.afterBuild(value);
      return { value, error: "", ms: performance.now() - t0, log: c.__log };
    } catch (e: any) {
      this.afterBuild(null);
      return { value: undefined, error: String(e?.stack || e).slice(0, 2000), ms: performance.now() - t0, log: c.__log };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** Build from a module the project owns, rather than from a recorded snippet. */
  async runFile(build: (T: any, p: Record<string, any>, ctx?: any) => Promise<any>, params: Record<string, any>):
    Promise<{ error: string; ms: number }> {
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    const t0 = performance.now();
    this.beforeBuild();
    try {
      // The SAME context the blob wrapper destructures, so a script says the same things
      // whichever way the editor happens to run it.
      const out = await build(this.T, params, this.ctx(params));
      for (const o of Array.isArray(out) ? out : [out]) if (o?.isObject3D) this.subject.add(o);
      this.afterBuild(out);
      return { error: "", ms: performance.now() - t0 };
    } catch (e: any) {
      this.afterBuild(null);
      return { error: String(e?.stack || e?.message || e).slice(0, 2000), ms: performance.now() - t0 };
    }
  }

  /** The studio's world goes back on before every build, so what the code sets is what it set. */
  private beforeBuild() {
    const s = this.studioWorld;
    if (!s) return;
    this.scene.background = s.background;
    this.scene.fog = s.fog;
    this.scene.environment = s.environment;
  }

  /**
   * After the code ran: index, and lift out what makes it a SCENE rather than an asset.
   *
   * A world is taken from two places, because code sets it in two: a returned THREE.Scene carries
   * its own background, fog and environment; and code handed `scene` in its context may set them
   * straight onto it. Either way the studio's own world goes back on and the asset's is kept
   * aside, so the Scene World toggle decides which one is drawn rather than the last writer.
   */
  private afterBuild(out: any) {
    this.subject.updateMatrixWorld(true);
    // A mirrored game brings its sky with it; an asset built from a file does not have one.
    if (this.isLive) this.tameShells(); else this.shells.clear();
    const s = this.studioWorld;
    let world: { background: any; fog: any; environment: any } | null = null;
    const returned = Array.isArray(out) ? out.find((o: any) => o?.isScene) : out?.isScene ? out : null;
    if (returned && (returned.background || returned.fog || returned.environment)) {
      world = { background: returned.background, fog: returned.fog, environment: returned.environment };
    }
    if (s && (this.scene.background !== s.background || this.scene.fog !== s.fog || this.scene.environment !== s.environment)) {
      world = {
        background: this.scene.background !== s.background ? this.scene.background : world?.background,
        fog: this.scene.fog !== s.fog ? this.scene.fog : world?.fog,
        environment: this.scene.environment !== s.environment ? this.scene.environment : world?.environment,
      };
      this.scene.background = s.background;
      this.scene.fog = s.fog;
      this.scene.environment = s.environment;
    }
    this.assetWorld = world;
    this.assetLights = [];
    this.subject.traverse((o: any) => { if (o.isLight) this.assetLights.push(o); });
    this.index();
    this.selection = new Set([...this.selection].filter((k) => this.objs.has(k)));
    if (!this.objs.has(this.active)) this.active = "";
    if (this.nav.through && !this.objs.get(this.nav.through)?.isCamera) this.nav.through = "";
    this.placeGizmo();
    this.refreshNormals();
    this.refreshOrigins();
    this.syncCamera();
  }

  /** The asset brought its own lights. */
  get hasSceneLights(): boolean { return this.assetLights.length > 0; }
  /** The asset set a background, a fog or an environment of its own. */
  get hasSceneWorld(): boolean { return !!this.assetWorld; }

  // ------------------------------------------------------------------ the asset
  setAsset(group: any) {
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    this.clearRig();
    this.normalsObj = null;
    this.originsObj = null;
    if (group) this.subject.add(group);
    this.subject.updateMatrixWorld(true);
    this.index();
    // A selection made before a rebuild is kept if the parts are still there, which is what makes
    // dragging a slider feel like editing one thing rather than reloading a document.
    this.selection = new Set([...this.selection].filter((k) => this.objs.has(k)));
    if (!this.objs.has(this.active)) this.active = "";
  }

  /** Put the sidecar's placements back into a scene the code has just rebuilt.
   *
   *  This runs AFTER the build and after the transform overrides, in that order and for the same
   *  reason a level editor loads its objects after the terrain: a placement is positioned in the
   *  world the code made, and a clone can only be made once the thing it copies exists. */
  async applyPlacedDoc(placed: any[] | undefined,
                       resolve: (ref: any) => Promise<any>): Promise<{ added: number; errors: string[] }> {
    const out = await applyPlaced(this.subject, placed as any, this.T, resolve);
    if (out.added) {
      this.subject.updateMatrixWorld(true);
      this.index();
      this.ev.onScene?.();
    }
    return out;
  }

  /** WHERE A NEW THING GOES WHEN YOU DO NOT SAY.
   *
   *  Under the camera's own target, dropped to the ground plane, which is where a person is
   *  looking and therefore where they mean. Not the world origin: on a big level the origin is
   *  usually off screen, and an object placed somewhere you are not looking reads as an object
   *  that failed to appear. */
  dropPoint(): [number, number, number] {
    const t = this.nav.target;
    return [Math.round(t.x * 100) / 100, 0, Math.round(t.z * 100) / 100];
  }

  /** Put an object into the subject and select it. `placedId` marks it as the editor's own, which
   *  is what later tells "remove it" apart from "hide what the game built". */
  addObject(obj: any, name = "", placedId = ""): string {
    if (!obj) return "";
    if (name) obj.name = name;
    if (placedId) obj.userData.studioPlaced = placedId;
    this.subject.add(obj);
    this.subject.updateMatrixWorld(true);
    this.index();
    const key = this.keys.get(obj) || "";
    if (key) this.select([key]);
    this.ev.onScene?.();
    return key;
  }

  /** Take one out. Only an object the editor placed can really go: a game builds its own world
   *  from code every run, so removing one of ITS objects here would last until the next reload
   *  and no longer. Hiding it is the honest operation, and it is what the sidecar can replay. */
  removeKey(key: string): { removed: boolean; hidden: boolean } {
    const o = this.objs.get(key);
    if (!o) return { removed: false, hidden: false };
    if (placedIdOf(o)) {
      const parent = o.parent;
      if (parent) drop(parent, o);
      this.selection.delete(key);
      if (this.active === key) this.active = "";
      this.index();
      this.placeGizmo();
      this.ev.onSelect([...this.selection], this.active);
      this.ev.onScene?.();
      return { removed: true, hidden: false };
    }
    o.visible = false;
    this.ev.onEdit("part", key, { hidden: true });
    this.ev.onScene?.();
    return { removed: false, hidden: true };
  }

  /** A copy, offset by a metre so it is not hiding inside the original. Geometry and materials are
   *  shared by `clone()`, which is what you want: a hundred copies of one rock cost one rock. */
  duplicateKey(key: string, offset = 1): { key: string; object: any } | null {
    const o = this.objs.get(key);
    if (!o || o === this.subject) return null;
    const copy = o.clone(true);
    copy.position.x += offset;
    copy.name = (o.name || "object") + " copy";
    const id = "p" + Math.random().toString(36).slice(2, 9);
    copy.userData = { ...copy.userData, studioPlaced: id };
    const k = this.addObject(copy, copy.name, id);
    return k ? { key: k, object: copy } : null;
  }

  /** Every object the editor placed, with the transform it has now — the half of the sidecar that
   *  describes things the game's own code knows nothing about. */
  placedNow(): { id: string; name: string; pos: number[]; rot: number[]; scale: number[] }[] {
    const out: any[] = [];
    for (const c of this.subject.children) {
      const id = c.userData?.studioPlaced;
      if (!id) continue;
      out.push({
        id: String(id), name: c.name || String(id),
        pos: [r4(c.position.x), r4(c.position.y), r4(c.position.z)],
        rot: [r4(c.rotation.x), r4(c.rotation.y), r4(c.rotation.z)],
        scale: [r4(c.scale.x), r4(c.scale.y), r4(c.scale.z)],
      });
    }
    return out;
  }

  /** Stable keys, from the same function the runtime applier uses, so a key written here is
   *  always the key a game finds. Then the icons for anything with no surface. */
  private index() {
    this.keys = stableKeys(this.keyRoot());
    this.dropSolidMats();
    this.objs.clear();
    this.baseXf.clear();
    for (const [o, key] of this.keys) {
      this.objs.set(key, o);
      this.baseXf.set(key, {
        pos: [o.position.x, o.position.y, o.position.z],
        rot: [o.rotation.x, o.rotation.y, o.rotation.z],
        scale: [o.scale.x, o.scale.y, o.scale.z],
      });
    }
    this.rebuildExtras();
  }

  private rebuildExtras() {
    const T = this.T;
    for (const c of this.extras.children.slice()) drop(this.extras, c);
    this.extraItems = [];
    const b = this.boundsOf(this.subject);
    const reach = Math.min(2.5, Math.max(0.08, (b?.radius || 1) * 0.3));
    for (const [o, key] of this.keys) {
      const kind = extraKind(o);
      if (!kind) continue;
      const hex = "#" + (o.isLight && o.color ? o.color.getHexString() : "cfd6e2");
      const sprite = new T.Sprite(new T.SpriteMaterial({
        map: extraIcon(T, kind, hex), sizeAttenuation: false, depthTest: true, depthWrite: false, transparent: true,
      }));
      sprite.userData.key = key;
      sprite.renderOrder = 880;
      let lines: any = null;
      if (o.isCamera) lines = cameraOutline(T, o, reach, 0xcfd6e2);
      else if (o.isSpotLight || o.isDirectionalLight) lines = lightOutline(T, o, reach * (o.isSpotLight ? 1.6 : 1), o.color?.getHex?.() ?? 0xffffff);
      if (lines) { lines.matrixAutoUpdate = false; this.extras.add(lines); }
      this.extras.add(sprite);
      this.extraItems.push({ key, obj: o, sprite, lines });
    }
  }

  /** Icons follow their objects every frame: a light moved by the gizmo, or by the code. */
  private updateExtras(cam: any) {
    const T = this.T;
    const show = this.overlays.extras;
    this.extras.visible = show;
    if (!show) return;
    // The same pixel size at any distance, like the gizmo.
    const px = 22;
    const scale = cam.isOrthographicCamera
      ? (px * (cam.top - cam.bottom)) / Math.max(1, this.size.h)
      : (px * 2 * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(1, this.size.h);
    const p = new T.Vector3();
    for (const it of this.extraItems) {
      const o = it.obj;
      const vis = o.visible && o.parent !== null;
      it.sprite.visible = vis && this.nav.through !== it.key;
      if (it.lines) it.lines.visible = it.sprite.visible;
      if (!vis) continue;
      o.updateWorldMatrix(true, false);
      it.sprite.position.copy(o.getWorldPosition(p));
      it.sprite.scale.set(scale, scale, 1);
      const sel = this.selection.has(it.key);
      const tint = it.key === this.active ? THEME.active : sel ? THEME.select : 0xffffff;
      if (it.sprite.material.color.getHex() !== tint) it.sprite.material.color.setHex(tint);
      if (it.lines) {
        // A directional light points at its target; the outline is authored down -Z, so aim it.
        if (o.isDirectionalLight || o.isSpotLight) {
          const from = o.getWorldPosition(new T.Vector3());
          const to = o.target?.getWorldPosition ? o.target.getWorldPosition(new T.Vector3()) : new T.Vector3();
          const m = new T.Matrix4().lookAt(from, to, new T.Vector3(0, 1, 0));
          m.setPosition(from);
          it.lines.matrix.copy(m);
        } else {
          it.lines.matrix.copy(o.matrixWorld);
        }
        it.lines.matrixWorld.copy(it.lines.matrix);
        if (it.lines.material.color.getHex() !== tint && (sel || it.key === this.active)) it.lines.material.color.setHex(tint);
      }
    }
  }

  /** What a light or a camera answers to, live, for the panels. */
  extraOf(key: string): { kind: string; light?: any; camera?: any } | null {
    const o = this.objs.get(key);
    const kind = extraKind(o);
    if (!kind) return null;
    return { kind, light: o.isLight ? o : undefined, camera: o.isCamera ? o : undefined };
  }

  /** Set one property on a light or a camera by key; the caller records it as an override. */
  setProp(key: string, prop: string, value: number | string | boolean) {
    const o = this.objs.get(key);
    if (!o) return;
    if (prop === "color") { o.color?.set?.(value); const it = this.extraItems.find((i) => i.key === key); if (it && o.isLight) { it.sprite.material.map = extraIcon(this.T, extraKind(o) as ExtraKind, "#" + o.color.getHexString()); it.sprite.material.needsUpdate = true; if (it.lines) it.lines.material.color.copy(o.color); } return; }
    if (prop === "shadow") { o.castShadow = !!value; return; }
    if (prop in o) o[prop] = value;
    if (o.isCamera) { o.updateProjectionMatrix?.(); if (this.nav.through === key) this.syncCamera(); }
  }

  /** The scene report from the operations library, on what is built right now. */
  sceneInfo(): SceneReport { return sceneReport(this.subject); }

  /** The first mesh a part holds — the part itself when it is one. */
  meshOf(key: string): any {
    const o = this.objs.get(key);
    if (!o) return null;
    if (o.isMesh) return o;
    let found: any = null;
    o.traverse((c: any) => { if (!found && c.isMesh && c.geometry?.attributes?.position) found = c; });
    return found;
  }

  /**
   * Bake a map onto a part and put it on the part's material. The part is unwrapped first when it
   * has no UVs, and its material is made its own, so a bake for this part cannot land on another
   * part that shared the material. Returns the pixels for a preview.
   */
  bakePart(key: string, kind: "ao" | "curvature" | "normal", size = 256, rays = 24): { width: number; height: number; data: Uint8ClampedArray } | null {
    const mesh = this.meshOf(key);
    if (!mesh) return null;
    const T = this.T, ops = this.ops;
    let g = mesh.geometry;
    if (!g.attributes.uv) { g = ops.unwrap(g); mesh.geometry = g; }
    else if (!g.attributes.uv1) g.setAttribute("uv1", g.attributes.uv.clone());
    const b = this.boundsOf(mesh);
    const radius = b?.radius || 1;
    let baked: { width: number; height: number; data: Uint8ClampedArray };
    if (kind === "ao") baked = ops.bakeAO(g, size, { rays, distance: radius * 2 });
    else if (kind === "curvature") baked = ops.bakeCurvature(g, size, {});
    else baked = ops.bakeNormalMap(g, ops.subsurf(g, 2, { creaseAngle: 0 }), size, { distance: radius * 0.05 });
    const tex = ops.texture(baked, { srgb: false });
    if (Array.isArray(mesh.material)) return baked;
    if (!mesh.material.userData?.__own) { mesh.material = mesh.material.clone(); mesh.material.userData.__own = true; }
    const m = mesh.material;
    if (kind === "ao") { m.aoMap = tex; m.aoMapIntensity = 1; }
    else if (kind === "normal") { m.normalMap = tex; if (m.normalScale?.set) m.normalScale.set(1, 1); }
    else { m.userData.curvatureMap = tex; }
    m.needsUpdate = true;
    void T;
    return baked;
  }

  keyOf(o: any): string { return this.keys.get(o) || ""; }
  objectOf(key: string): any { return this.objs.get(key); }

  parts(): PartInfo[] {
    const out: PartInfo[] = [];
    const T = this.T;
    const box = new T.Box3();
    this.subject.updateMatrixWorld(true);
    const walk = (o: any, depth: number, parent: string) => {
      const key = this.keys.get(o);
      if (key) {
        let meshes = 0, tris = 0;
        o.traverse((c: any) => {
          if (!c.isMesh && !c.isPoints && !c.isLine) return;
          meshes++;
          const g = c.geometry;
          if (g?.index) tris += g.index.count / 3;
          else if (g?.attributes?.position) tris += g.attributes.position.count / 3;
        });
        box.makeEmpty();
        box.expandByObject(o);
        let px = 0;
        let at = { x: 0, y: 0, behind: true };
        if (!box.isEmpty()) {
          const s = this.screenExtent(box);
          px = s.px;
          at = s.at;
        }
        out.push({
          key, name: o.name || "(unnamed)",
          type: o.isMesh ? "mesh" : o.isLight ? "light" : o.isCamera ? "camera" : o.isBone ? "bone" : o.children?.length ? "group" : o.type || "object",
          depth, parent, meshes, triangles: Math.round(tris), visible: o.visible, px, at,
        });
      }
      for (const c of o.children) walk(c, key ? depth + 1 : depth, key || parent);
    };
    walk(this.subject, 0, "");
    return out;
  }

  /** Longest on-screen edge of a world box, in real pixels, and where to put its label. */
  private screenExtent(box: any): { px: number; at: { x: number; y: number; behind: boolean } } {
    const T = this.T;
    const c = box.getCenter(new T.Vector3());
    const s = box.getSize(new T.Vector3());
    let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9, behind = false;
    const p = new T.Vector3();
    for (let i = 0; i < 8; i++) {
      p.set(c.x + (i & 1 ? 0.5 : -0.5) * s.x, c.y + (i & 2 ? 0.5 : -0.5) * s.y, c.z + (i & 4 ? 0.5 : -0.5) * s.z);
      const q = project(T, p, this.camera, this.size);
      if (q.behind) behind = true;
      minX = Math.min(minX, q.x); maxX = Math.max(maxX, q.x);
      minY = Math.min(minY, q.y); maxY = Math.max(maxY, q.y);
    }
    const top = project(T, new T.Vector3(c.x, c.y + s.y / 2, c.z), this.camera, this.size);
    return {
      px: behind ? 0 : Math.round(Math.max(maxX - minX, maxY - minY)),
      at: { x: top.x, y: top.y, behind: behind || top.behind },
    };
  }

  stats(): Stats {
    let objects = 0, meshes = 0, tris = 0;
    const mats = new Set<any>();
    this.subject.traverse((o: any) => {
      objects++;
      if (!o.isMesh && !o.isPoints && !o.isLine) return;
      meshes++;
      const g = o.geometry;
      if (g?.index) tris += g.index.count / 3;
      else if (g?.attributes?.position) tris += g.attributes.position.count / 3;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) mats.add(m);
    });
    const b = this.boundsOf(this.subject);
    const info = this.renderer.info;
    const n = this.frameTimes.length;
    const avg = n ? this.frameTimes.reduce((a, c) => a + c, 0) / n : 0;
    return {
      objects: Math.max(0, objects - 1), meshes, triangles: Math.round(tris), materials: mats.size,
      drawCalls: info?.render?.calls || 0,
      bbox: b ? [round3(b.size.x), round3(b.size.y), round3(b.size.z)] : null,
      fps: avg > 0 ? Math.round(1000 / avg) : 0,
    };
  }

  // ------------------------------------------------------------------ selection
  pick(ndc: { x: number; y: number }): string {
    this.ray.setFromCamera(ndc as any, this.camera);
    // Icons first: a light is a sprite with nothing behind it to hit, and it is drawn on top.
    if (this.overlays.extras && this.extraItems.length) {
      const sprites = this.extraItems.filter((i) => i.sprite.visible).map((i) => i.sprite);
      const sh = this.ray.intersectObjects(sprites, false);
      if (sh.length) return sh[0].object.userData.key as string;
    }
    const hits = this.ray.intersectObject(this.subject, true);
    for (const h of hits) {
      if (!h.object.visible) continue;
      // Walk up to the nearest object that owns a key: clicking a leaf of a group should select
      // the piece a person would name, not an anonymous inner mesh.
      let o = h.object;
      while (o && o !== this.subject && !this.keys.has(o)) o = o.parent;
      const k = o && this.keys.get(o);
      if (k) return k;
    }
    return "";
  }

  pickBone(ndc: { x: number; y: number }): string {
    if (!this.rig) return "";
    this.ray.setFromCamera(ndc as any, this.camera);
    const hits = this.ray.intersectObjects(this.rig.pickables(), false);
    return hits.length ? (hits[0].object.userData.boneName as string) : "";
  }

  select(keys: string[], additive = false) {
    if (!additive) this.selection.clear();
    for (const k of keys) { if (this.selection.has(k) && additive) this.selection.delete(k); else this.selection.add(k); }
    this.active = keys.length ? keys[keys.length - 1] : [...this.selection].pop() || "";
    if (!this.selection.has(this.active)) this.active = [...this.selection].pop() || "";
    this.placeGizmo();
    this.ev.onSelect([...this.selection], this.active);
  }

  selectAll() { const root = this.keyRoot(); this.select([...this.objs.keys()].filter((k) => this.objs.get(k)?.parent === root)); }
  deselectAll() { this.selection.clear(); this.active = ""; this.placeGizmo(); this.ev.onSelect([], ""); }

  selectBone(name: string, additive = false) {
    if (!additive) this.boneSelection.clear();
    if (name) { if (this.boneSelection.has(name) && additive) this.boneSelection.delete(name); else this.boneSelection.add(name); }
    this.activeBone = name;
    if (this.rig) highlightBone(this.rig, this.boneSelection, this.activeBone);
    this.placeGizmo();
  }

  /** Everything whose projected centre lands inside the rectangle. Blender's B, near enough. */
  boxSelect(r: { x0: number; y0: number; x1: number; y1: number }, additive: boolean) {
    const T = this.T;
    const x0 = Math.min(r.x0, r.x1), x1 = Math.max(r.x0, r.x1);
    const y0 = Math.min(r.y0, r.y1), y1 = Math.max(r.y0, r.y1);
    const hit: string[] = [];
    const box = new T.Box3();
    for (const [key, o] of this.objs) {
      if (!o.visible || o.parent !== this.keyRoot()) continue;
      box.makeEmpty();
      box.expandByObject(o);
      // A light or a camera has no box; it is where it is.
      const c = box.isEmpty() ? (o.isLight || o.isCamera ? o.getWorldPosition(new T.Vector3()) : null) : box.getCenter(new T.Vector3());
      if (!c) continue;
      const p = project(T, c, this.camera, this.size);
      if (!p.behind && p.x >= x0 && p.x <= x1 && p.y >= y0 && p.y <= y1) hit.push(key);
    }
    this.select(hit, additive);
  }

  private placeGizmo() {
    const T = this.T;
    if (this.mode === "pose") {
      const b = this.activeBone && this.rig?.byName.get(this.activeBone);
      if (!b) { this.gizmo.show(false); return; }
      b.updateMatrixWorld(true);
      // With IK on, the move gizmo sits on the TAIL — the end that gets dragged to a target.
      const ik = this.ikDepth > 0 && this.gizmo.mode === "move";
      const p = ik ? this.boneTail(b) : b.getWorldPosition(new T.Vector3());
      this.gizmo.place([p.x, p.y, p.z], b.getWorldQuaternion(new T.Quaternion()));
      this.gizmo.show(true);
      return;
    }
    const objs = [...this.selection].map((k) => this.objs.get(k)).filter(Boolean);
    if (!objs.length) { this.gizmo.show(false); return; }
    const box = new T.Box3();
    for (const o of objs) box.expandByObject(o);
    const c = box.isEmpty() ? objs[0].getWorldPosition(new T.Vector3()) : box.getCenter(new T.Vector3());
    const a = this.active && this.objs.get(this.active);
    this.gizmo.place([c.x, c.y, c.z], a ? a.getWorldQuaternion(new T.Quaternion()) : undefined);
    this.gizmo.show(true);
  }

  // ------------------------------------------------------------------ transforms
  beginDrag() {
    if (this.mode === "pose") {
      this.pose0 = {};
      this.poseStart = this.posedNow();
      this.ikChain = [];
      const tipBone = this.activeBone && this.rig?.byName.get(this.activeBone);
      this.ikTail0 = tipBone ? this.boneTail(tipBone) : null;
      for (const n of this.boneSelection) {
        const b = this.rig?.byName.get(n);
        if (!b) continue;
        const e = new this.T.Euler().setFromQuaternion(
          b.userData.restQuat.clone().invert().multiply(b.quaternion), "XYZ");
        this.pose0[n] = [e.x, e.y, e.z];
      }
      return;
    }
    this.drag0 = new Map();
    for (const k of this.selection) {
      const o = this.objs.get(k);
      if (!o) continue;
      this.drag0.set(k, {
        pos: [o.position.x, o.position.y, o.position.z],
        rot: [o.rotation.x, o.rotation.y, o.rotation.z],
        scale: [o.scale.x, o.scale.y, o.scale.z],
      });
    }
  }

  private previewDelta(d: DragDelta) {
    const T = this.T;
    if (this.mode === "pose") {
      if (!this.pose0 || !this.rig) return;
      // Inverse kinematics: a MOVE of the active bone drags its tail, and the chain above it
      // follows. The solve starts from the pose at the start of the drag every time, so a long
      // drag does not accumulate its own history.
      if (d.move && this.ikDepth > 0 && this.activeBone && this.ikTail0 && this.poseStart) {
        applyPose(T, this.rig, this.poseStart);
        const target: V3 = [this.ikTail0.x + d.move[0], this.ikTail0.y + d.move[1], this.ikTail0.z + d.move[2]];
        const r = solveChain(T, this.rig, this.activeBone, target, this.ikDepth, this.poseStart);
        this.ikChain = r.chain;
        applyPose(T, this.rig, r.pose);
        this.placeGizmo();
        return;
      }
      const pose: Record<string, V3> = { ...this.posedNow(), };
      for (const [name, e0] of Object.entries(this.pose0)) {
        if (d.mode !== "rotate" || !d.rotate) continue;
        const b = this.rig.byName.get(name);
        if (!b) continue;
        const parentQ = new T.Quaternion();
        b.parent?.getWorldQuaternion(parentQ);
        // The gizmo hands back a WORLD axis; a bone pose is stored in its own rest frame, so the
        // axis has to come home through the parent and the rest rotation before it is applied.
        const local = new T.Vector3(...d.rotate.axis).applyQuaternion(parentQ.clone().invert());
        const q0 = new T.Quaternion().setFromEuler(new T.Euler(e0[0], e0[1], e0[2], "XYZ"));
        const dq = new T.Quaternion().setFromAxisAngle(local.normalize(), d.rotate.angle);
        const e = new T.Euler().setFromQuaternion(
          b.userData.restQuat.clone().invert().multiply(dq).multiply(b.userData.restQuat).multiply(q0), "XYZ");
        pose[name] = [e.x, e.y, e.z];
      }
      applyPose(T, this.rig, pose);
      this.placeGizmo();
      return;
    }
    if (!this.drag0) return;
    for (const [k, s] of this.drag0) {
      const o = this.objs.get(k);
      if (!o) continue;
      if (d.move) {
        // The delta is world; the object lives in its parent, so it arrives through the inverse.
        const v = new T.Vector3(...d.move);
        const pq = new T.Quaternion();
        o.parent?.getWorldQuaternion(pq);
        const ps = new T.Vector3(1, 1, 1);
        o.parent?.getWorldScale(ps);
        v.applyQuaternion(pq.invert());
        v.divide(new T.Vector3(ps.x || 1, ps.y || 1, ps.z || 1));
        o.position.set(s.pos[0] + v.x, s.pos[1] + v.y, s.pos[2] + v.z);
      }
      if (d.rotate) {
        const pq = new T.Quaternion();
        o.parent?.getWorldQuaternion(pq);
        const axis = new T.Vector3(...d.rotate.axis).applyQuaternion(pq.invert()).normalize();
        const q0 = new T.Quaternion().setFromEuler(new T.Euler(s.rot[0], s.rot[1], s.rot[2], o.rotation.order));
        const dq = new T.Quaternion().setFromAxisAngle(axis, d.rotate.angle);
        o.quaternion.copy(dq.multiply(q0));
      }
      if (d.scale) {
        o.scale.set(s.scale[0] * d.scale[0], s.scale[1] * d.scale[1], s.scale[2] * d.scale[2]);
      }
    }
    this.subject.updateMatrixWorld(true);
    this.placeGizmo();
  }

  private commitDelta(d: DragDelta) {
    this.previewDelta(d);
    if (this.mode === "pose") {
      const pose = this.posedNow();
      const touched = new Set<string>([...this.boneSelection, ...this.ikChain]);
      for (const n of touched) if (pose[n]) this.ev.onEdit("pose", n, pose[n]);
      this.pose0 = null;
      this.poseStart = null;
      this.ikChain = [];
      return;
    }
    for (const k of this.selection) {
      const o = this.objs.get(k);
      if (!o) continue;
      this.ev.onEdit("part", k, {
        pos: [r5(o.position.x), r5(o.position.y), r5(o.position.z)],
        rot: [r5(o.rotation.x), r5(o.rotation.y), r5(o.rotation.z)],
        scale: [r5(o.scale.x), r5(o.scale.y), r5(o.scale.z)],
      } as PartOverride);
    }
    this.drag0 = null;
  }

  private revertDelta() {
    if (this.mode === "pose") {
      if (this.pose0 && this.rig) applyPose(this.T, this.rig, { ...this.posedNow(), ...this.pose0 });
      this.pose0 = null;
      this.placeGizmo();
      return;
    }
    if (this.drag0) {
      for (const [k, s] of this.drag0) {
        const o = this.objs.get(k);
        if (!o) continue;
        o.position.set(...s.pos);
        o.rotation.set(...s.rot);
        o.scale.set(...s.scale);
      }
      this.subject.updateMatrixWorld(true);
    }
    this.drag0 = null;
    this.placeGizmo();
  }

  posedNow(): Record<string, V3> {
    const out: Record<string, V3> = {};
    if (!this.rig) return out;
    for (const b of this.rig.bones) {
      const e = new this.T.Euler().setFromQuaternion(
        b.userData.restQuat.clone().invert().multiply(b.quaternion), "XYZ");
      if (Math.abs(e.x) + Math.abs(e.y) + Math.abs(e.z) > 1e-6) out[b.name] = [r5(e.x), r5(e.y), r5(e.z)];
    }
    return out;
  }

  setGizmoMode(m: GizmoMode) { this.gizmo.setMode(m); }
  setGizmoSpace(s: "global" | "local") { this.gizmo.space = s; this.placeGizmo(); }

  // ------------------------------------------------------------------ overrides
  /** Put the saved edits back on top of a freshly built asset. By name, so a rebuild with new
   *  parameters keeps them — which is the whole reason overrides exist rather than a saved mesh. */
  applyOverrides(edits: Edits) {
    // The same function a game calls on its own copy of the sidecar. One implementation, so the
    // editor can never show an edit the game would apply differently.
    applyEdits(this.keyRoot(), { parts: edits.parts, mods: [] });
    for (const it of this.extraItems) if (it.obj.isLight && edits.parts[it.key]?.color) this.setProp(it.key, "color", edits.parts[it.key].color!);
    this.subject.updateMatrixWorld(true);
    this.placeGizmo();
  }

  /**
   * Run the modifier stack over what the code just built.
   *
   * In order, and after every rebuild — that is the whole difference between a modifier and a
   * one-shot edit. A weld baked once would be thrown away the next time a slider moved; a weld in
   * the stack is re-applied to the new geometry, so the model stays welded while it changes shape.
   *
   * `skin` and any whole-asset op replace the subject with a single merged mesh, which is exactly
   * what it is for: thirty primitives in, one surface out.
   */
  applyMods(mods: Mod[]): { applied: number; errors: string[] } {
    const live = mods.filter((m) => !m.off);
    if (!live.length) return { applied: 0, errors: [] };
    const r = applyEdits(this.keyRoot(), { parts: {}, mods: live }, this.ops);
    const errors = [...r.errors, ...r.missing.map((k) => "no part called " + k)];
    const applied = r.mods;
    if (applied) {
      this.subject.updateMatrixWorld(true);
      this.index();
      this.selection = new Set([...this.selection].filter((k) => this.objs.has(k)));
      if (!this.objs.has(this.active)) this.active = "";
      this.placeGizmo();
    }
    return { applied, errors };
  }

  /** The defect report for whatever is selected, or the whole asset. */
  inspect(key = ""): Defects {
    const target = key ? this.objs.get(key) : this.subject;
    return this.ops.check(target || this.subject);
  }

  resetPart(key: string) {
    const o = this.objs.get(key);
    const b = this.baseXf.get(key);
    if (!o || !b) return;
    o.position.set(...b.pos);
    o.rotation.set(...b.rot);
    o.scale.set(...b.scale);
    o.visible = true;
    this.subject.updateMatrixWorld(true);
    this.placeGizmo();
  }

  setVisible(key: string, on: boolean) {
    const o = this.objs.get(key);
    if (o) o.visible = on;
  }

  // ------------------------------------------------------------------ rig
  /** How a skin binding weighs its vertices; heat is Blender's automatic weights. */
  weightMethod: WeightMethod = "envelope";

  buildRigFrom(specs: Edits["bones"], mode: "parts" | "skin", pose: Record<string, V3>, weights?: WeightMethod) {
    this.clearRig();
    if (!specs.length) return;
    if (weights) this.weightMethod = weights;
    this.rig = buildRig(this.T, specs, mode);
    this.scene.add(this.rig.root);
    if (mode === "skin") bindSkin(this.T, this.rig, this.subject, 4, this.weightMethod);
    else bindParts(this.T, this.rig, this.subject);
    applyPose(this.T, this.rig, pose);
    this.rig.setDisplay(this.overlays.bones, this.overlays.bonesInFront);
    highlightBone(this.rig, this.boneSelection, this.activeBone);
    // Binding swaps meshes for skinned meshes, so the key index no longer points at what is drawn.
    this.index();
  }

  clearRig() {
    if (!this.rig) return;
    unbind(this.rig);
    try { this.scene.remove(this.rig.root); } catch { /* never added */ }
    this.rig.dispose();
    this.rig = null;
    this.boneSelection.clear();
    this.activeBone = "";
    if (this.mode === "pose") this.mode = "object";
  }

  setMode(m: Mode) {
    this.mode = m === "pose" && !this.rig ? "object" : m;
    this.placeGizmo();
  }

  // ------------------------------------------------------------------ animation
  /** Park the scene on a frame. Everything the clip does not key is left exactly as it was, so
   *  scrubbing a clip that only animates a tail does not reset the rest of the pose. */
  setFrame(f: number, basePose: Record<string, V3>) {
    this.frame = f;
    if (!this.clip) return;
    const at = evalClip(this.clip, f);
    if (this.rig) {
      const pose: Record<string, V3> = { ...basePose };
      for (const [name, o] of Object.entries(at)) if (o.rot) pose[name] = o.rot;
      applyPose(this.T, this.rig, pose);
    }
    for (const [key, o] of Object.entries(at)) {
      const t = this.objs.get(key);
      if (!t) continue;
      if (o.pos) t.position.set(o.pos[0], o.pos[1], o.pos[2]);
      if (o.rot && !this.rig?.byName.has(key)) t.rotation.set(o.rot[0], o.rot[1], o.rot[2]);
      if (o.scale) t.scale.set(o.scale[0], o.scale[1], o.scale[2]);
    }
    this.subject.updateMatrixWorld(true);
    this.placeGizmo();
  }

  // ------------------------------------------------------------------ rendering
  setShading(s: Shading) { this.shading = s; }
  setOverlays(o: Partial<Overlays>) {
    this.overlays = { ...this.overlays, ...o };
    this.grid.mesh.visible = this.overlays.grid;
    this.grid.setAxes(this.overlays.axes);
    if (this.rig) this.rig.setDisplay(this.overlays.bones, this.overlays.bonesInFront);
    if (!this.overlays.normals && this.normalsObj) { drop(this.scene, this.normalsObj); this.normalsObj = null; }
    if (!this.overlays.origins && this.originsObj) { drop(this.scene, this.originsObj); this.originsObj = null; }
  }

  /** The normals overlay is rebuilt rather than kept: it is a snapshot of geometry that a
   *  parameter change replaces wholesale, and a stale one points the wrong way. */
  refreshNormals() {
    if (this.normalsObj) { drop(this.scene, this.normalsObj); this.normalsObj = null; }
    if (!this.overlays.normals) return;
    const b = this.boundsOf(this.subject);
    if (!b) return;
    this.normalsObj = normalLines(this.T, this.subject, b.radius * 0.05);
    this.scene.add(this.normalsObj);
  }

  refreshOrigins() {
    if (this.originsObj) { drop(this.scene, this.originsObj); this.originsObj = null; }
    if (!this.overlays.origins) return;
    const T = this.T;
    const pts: number[] = [];
    const p = new T.Vector3();
    for (const [, o] of this.objs) { o.getWorldPosition(p); pts.push(p.x, p.y, p.z); }
    if (!pts.length) return;
    const g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(pts, 3));
    const m = new T.PointsMaterial({ color: THEME.active, size: 7, sizeAttenuation: false, depthTest: false });
    this.originsObj = new T.Points(g, m);
    this.originsObj.renderOrder = 890;
    this.originsObj.frustumCulled = false;
    this.scene.add(this.originsObj);
  }

  /** Every Solid stand-in returned to the driver. Called whenever the subject is re-indexed,
   *  because the materials the cache is keyed by are gone by then. */
  private dropSolidMats() {
    for (const set of this.solidMats.values()) {
      for (const m of [set.lit, set.flat, set.line, set.points]) m?.dispose?.();
    }
    this.solidMats.clear();
  }

  /** The Solid stand-in for one real material, made once and remembered. */
  private solidStandIn(src: any, kind: "mesh" | "line" | "points", flat: boolean): any {
    const slot = kind === "mesh" ? (flat ? "flat" : "lit") : kind;
    let have = this.solidMats.get(src);
    if (!have) { have = {}; this.solidMats.set(src, have); }
    if (!have[slot]) have[slot] = solidColorMaterial(this.T, src, kind, flat);
    return have[slot];
  }

  /** The same, for whatever a mesh actually carries — one material or a list of them. */
  private solidFor(src: any, o: any, flat: boolean): any {
    const kind = o.isLine ? "line" : o.isPoints ? "points" : "mesh";
    if (Array.isArray(src)) return src.map((s) => this.solidStandIn(s, kind, flat));
    return this.solidStandIn(src, kind, flat);
  }

  /**
   * The one material every surface is drawn with this frame, or `null` to leave each part with
   * its own, or a function to derive one PER PART from the one it already has.
   *
   * The third case is Solid with "Colour: Material": the part keeps its base colour and its
   * colour map, and loses everything else. Solid used to be a single grey, which meant the
   * viewport the editor opens on could not show that an asset had any colour at all.
   */
  private subjectMaterialFor(): any | null | ((src: any, o: any) => any) {
    if (this.shading === "material" || this.shading === "rendered") return null;
    if (this.shading === "wire") return this.mats.wire;
    if (this.solidLight === "matcap") return this.mats.matcap;
    if (this.solidColor === "single") return this.solidLight === "flat" ? this.mats.flat : this.mats.solid;
    const flat = this.solidLight === "flat";
    return (src: any, o: any) => this.solidFor(src, o, flat);
  }

  private swap(mat: any | null | ((src: any, o: any) => any), only?: any[]) {
    const list = only ?? [this.subject];
    const derive = typeof mat === "function" ? mat : null;
    for (const root of list) {
      root.traverse((o: any) => {
        if (!o.isMesh && !o.isPoints && !o.isLine) return;
        if (mat) {
          if (o.userData.__mat === undefined) o.userData.__mat = o.material;
          // Always derived from the part's OWN material, never from whatever a previous pass
          // happened to leave on it.
          o.material = derive ? derive(o.userData.__mat, o) : mat;
        } else if (o.userData.__mat !== undefined) {
          o.material = o.userData.__mat;
          delete o.userData.__mat;
        }
      });
    }
  }

  render() {
    const now = performance.now();
    if (this.lastRender) {
      this.frameTimes.push(now - this.lastRender);
      if (this.frameTimes.length > 40) this.frameTimes.shift();
    }
    this.lastRender = now;

    const r = this.renderer;
    // The camera object itself may have been moved this frame, by the gizmo or by the code.
    if (this.nav.through) this.syncCamera();
    const cam = this.camera;
    this.grid.update(cam.getWorldPosition(new this.T.Vector3()), this.nav.dist);
    this.gizmo.update(cam, this.size.h);
    this.applyWorld();
    this.updateExtras(cam);

    // X-ray: Blender's see-through. Every surface goes translucent, which is the only way to
    // pick a bone inside a body or check that a limb is where it looks like it is.
    const xray = this.overlays.xray;
    if (xray) this.subject.traverse((o: any) => {
      if (!o.isMesh) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!m) continue;
        if (m.userData.__xray === undefined) { m.userData.__xray = { t: m.transparent, o: m.opacity, d: m.depthWrite }; }
        m.transparent = true; m.opacity = 0.34; m.depthWrite = false;
      }
    });

    const base = this.subjectMaterialFor();
    this.swap(base);
    r.autoClear = true;
    r.render(this.scene, cam);
    r.autoClear = false;

    // The passes that answer a question the lit render cannot, each drawn over the top and only
    // over the subject: rendering the whole scene again would redraw the floor four times.
    if (this.overlays.outline && this.selection.size && this.shading !== "wire") {
      const sel = [...this.selection].map((k) => this.objs.get(k)).filter(Boolean);
      const activeObj = this.objs.get(this.active);
      for (const o of sel) {
        this.swap(o === activeObj ? this.mats.outlineActive : this.mats.outline, [o]);
        r.render(o, cam);
        this.swap(null, [o]);
      }
      this.swap(base);
    }
    if (this.overlays.wireframe && this.shading !== "wire") {
      this.swap(this.mats.wireOverlay);
      r.render(this.subject, cam);
    }
    if (this.overlays.faces) {
      this.swap(this.mats.faces);
      r.render(this.subject, cam);
    }
    this.swap(null);

    if (xray) this.subject.traverse((o: any) => {
      if (!o.isMesh) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        const s = m?.userData?.__xray;
        if (!s) continue;
        m.transparent = s.t; m.opacity = s.o; m.depthWrite = s.d;
        delete m.userData.__xray;
      }
    });

    // The gizmo lives in its own scene and is drawn last onto a cleared depth buffer, so no
    // overlay pass can ever cover the handle the pointer is on.
    r.clearDepth();
    r.render(this.gizmoScene, cam);
    r.autoClear = true;
  }

  /**
   * Which lights and which world are drawn this frame.
   *
   * The studio rig hides when the asset's own lights are in use. The asset's lights are switched
   * by LAYER rather than by `visible`, because `visible` is the user's — it is what the outliner
   * eye and the hidden override mean — and a light hidden by the user must stay dark under either
   * rig. A light on no layer lights nothing, and nothing else in the editor reads layers.
   */
  private applyWorld() {
    const useLights = this.sceneLights && this.assetLights.length > 0;
    this.lights.visible = !useLights;
    for (const l of this.assetLights) l.layers.mask = useLights ? 1 : 0;
    const s = this.studioWorld, a = this.assetWorld, e = this.worldEdit;
    if (!s) return;
    const useWorld = this.sceneWorld && (!!a || !!e);
    let bg = a?.background ?? null, fog = a?.fog ?? null;
    const env = a?.environment ?? null;
    // The edit goes on top of what the code set. Colour and fog objects are made once per value,
    // not once per frame.
    if (e) {
      const T = this.T, c = this.worldCache;
      if (e.background) {
        if (c.bgHex !== e.background) { c.bg = new T.Color(e.background); c.bgHex = e.background; }
        bg = c.bg;
      }
      if (e.fog === null) fog = null;
      else if (e.fog) {
        const key = JSON.stringify(e.fog);
        if (c.fogKey !== key) {
          c.fog = e.fog.type === "exp2"
            ? new T.FogExp2(e.fog.color, e.fog.density ?? 0.02)
            : new T.Fog(e.fog.color, e.fog.near ?? 1, e.fog.far ?? 50);
          c.fogKey = key;
        }
        fog = c.fog;
      }
    }
    this.scene.background = useWorld && bg ? bg : s.background;
    this.scene.fog = useWorld ? fog : s.fog;
    this.scene.environment = useWorld && env ? env : s.environment;
  }

  /** The code's own world as plain values, for the World panel to start from. Null when the
   *  code set none — the panel then edits a world that only the Scene it returns will carry. */
  assetWorldSpec(): { background?: string; fog?: { type: "linear" | "exp2"; color: string; near?: number; far?: number; density?: number } | null } | null {
    const a = this.assetWorld;
    if (!a) return null;
    const out: ReturnType<EditWorld["assetWorldSpec"]> = {};
    if (a.background?.isColor) out!.background = "#" + a.background.getHexString();
    const f = a.fog;
    out!.fog = !f ? null : f.isFogExp2
      ? { type: "exp2", color: "#" + f.color.getHexString(), density: f.density }
      : { type: "linear", color: "#" + f.color.getHexString(), near: f.near, far: f.far };
    return out;
  }

  /**
   * A scene handed over as three's own JSON — what a running game gives through the live link.
   * The ObjectLoader is core three, so the copy is faithful down to the materials; textures
   * arrive as data URLs and fill in as they decode.
   */
  async loadJSON(json: any): Promise<{ error: string }> {
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    this.clearRig();
    this.beforeBuild();
    try {
      const loader = new this.T.ObjectLoader();
      const obj = await new Promise<any>((res, rej) => {
        try { loader.parse(json, (o: any) => res(o)); } catch (e) { rej(e); }
      });
      if (obj?.isObject3D) this.subject.add(obj);
      this.afterBuild(obj);
      return { error: obj?.isObject3D ? "" : "the snapshot held no object" };
    } catch (e: any) {
      this.afterBuild(null);
      return { error: String(e?.message || e).slice(0, 800) };
    }
  }

  shot(): string {
    try { this.render(); return this.canvas.toDataURL("image/png"); }
    catch (e) { return "error:" + String(e).slice(0, 200); }
  }

  dispose() {
    this.clearRig();
    for (const c of this.subject.children.slice()) drop(this.subject, c);
    if (this.normalsObj) drop(this.scene, this.normalsObj);
    if (this.originsObj) drop(this.scene, this.originsObj);
    drop(this.scene, this.extras);
    this.grid.dispose();
    this.gizmo.dispose();
    this.dropSolidMats();
    for (const m of Object.values(this.mats)) { try { m.dispose?.(); } catch { /* gone */ } }
    try { this.scene.environment?.dispose?.(); } catch { /* gone */ }
    this.renderer.dispose();
    // A viewer that keeps a context per open is blank within a minute: a browser allows about
    // sixteen, and dispose() alone leaves this one alive until the canvas is collected.
    try { this.renderer.forceContextLoss?.(); } catch { /* already lost */ }
    void this.lights;
  }
}

// ------------------------------------------------------------------ helpers
const r5 = (n: number) => Math.round(n * 1e5) / 1e5;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function transparentFaces(T: any): any {
  const m = facesMaterial(T);
  m.transparent = true;
  m.depthWrite = false;
  m.opacity = 0.55;
  return m;
}

// In a game page `import('/src/parts.js')` meant that game's dev server. Inside a blob module it
// means the origin of the Studio, which has no such file, so when the dev server of the project
// is known the root- and dot-relative specifiers are pointed back at it.
function retargetImports(code: string, devUrl: string): string {
  const base = devUrl.replace(/\/+$/, "");
  return code.replace(/import\(\s*(['"`])(?:\.\/|\/(?!\/))/g, (_m, q: string) => `import(${q}${base}/`);
}

/** The forge's environment: sky over ground with one warm blob, so a metal has something to
 *  reflect. It lights the scene without ever being drawn. */
function envCanvas(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 128;
  const g = c.getContext("2d")!;
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "#dce8ff");
  grad.addColorStop(0.5, "#8fa2bd");
  grad.addColorStop(1, "#2a2a30");
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 128);
  const blob = g.createRadialGradient(70, 40, 2, 70, 40, 44);
  blob.addColorStop(0, "rgba(255,240,210,1)");
  blob.addColorStop(1, "rgba(255,240,210,0)");
  g.fillStyle = blob;
  g.fillRect(0, 0, 256, 128);
  return c;
}

export { VIEWS, FOV };
export type { Axis, DragDelta, GizmoMode };
