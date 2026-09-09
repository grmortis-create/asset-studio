"""A lit studio inside the running game, so code that makes an asset can be looked at.

This is the Blender loop for a project whose assets are written, not modelled. In Blender an
agent runs a script, takes a viewport screenshot, and iterates. Here the same loop needs three
things a game page does not offer on its own:

  * an ENGINE to build with. Not a second copy — the forge imports the exact module URL the game
    already loaded (Vite serves it at `/node_modules/.vite/deps/playcanvas.js?v=…`), so
    `module.Application === app.constructor` is true and the asset is built by the same code that
    will ship. Bringing a bundled engine of our own would have meant judging a different renderer
    from the one the game runs.
  * a STUDIO. Nobody judges a sword by dropping it into a fog-lerped candy world at 40 pixels.
    A neutral backdrop, a three-point rig and a camera that frames the subject are what turn a
    screenshot into a look, and they are exactly the part an agent should never have to write.
  * ISOLATION. The forge is a second canvas and a second scene, off-screen, beside the game. The
    game is never touched, never paused, and never has to be restarted afterwards.

It is injected on demand rather than with the always-on shim. Most sessions never forge anything,
and a game page should not carry a renderer it will not use.

The subject can be 3D or 2D. A procedural texture — the arena writes several by hand, as canvas
gradients — is judged flat on a checkerboard so its alpha is visible, because a normal map or a
soft blob viewed as a lit quad tells you nothing.
"""
from __future__ import annotations

FORGE = r"""
(() => {
if (window.__forge) return;

var F = {};
try { Object.defineProperty(window, '__forge', { value: F, configurable: true, writable: true }); }
catch (e) { window.__forge = F; }

var S = null;                       /* the studio, once built */
var log = [];
var r3 = function (n) { return typeof n === 'number' ? Math.round(n * 1000) / 1000 : n; };

/* ------------------------------------------------------------------ engine
   The module the game already loaded, found by URL among the page's own resources. Importing it
   again is a module-cache hit, so it is the SAME namespace object — not a second engine. */
var kindOf = function (m) {
  try {
    if (m.WebGLRenderer && m.Scene && m.PerspectiveCamera) return 'three';
    if (m.Application && m.Entity && m.StandardMaterial) return 'playcanvas';
  } catch (e) {}
  return '';
};
F.engineUrls = function (want) {
  var names = [];
  try {
    names = performance.getEntriesByType('resource').map(function (r) { return r.name; });
  } catch (e) {}
  var pats = [];
  if (!want || want === 'playcanvas') pats.push(/playcanvas/i);
  if (!want || want === 'three') pats.push(/(^|[\/.])three([.\-]|$)/i, /three/i);
  var out = [];
  for (var p = 0; p < pats.length; p++) {
    for (var i = 0; i < names.length; i++) {
      if (pats[p].test(names[i]) && /\.(m?js)(\?|$)/.test(names[i]) && out.indexOf(names[i]) < 0) {
        out.push(names[i]);
      }
    }
  }
  /* Nothing loaded yet — the game may not have booted. Try where a bundler would have put it. */
  out.push('/node_modules/playcanvas/build/playcanvas.mjs');
  out.push('/node_modules/three/build/three.module.js');
  return out;
};

var loadEngine = async function (want) {
  var urls = F.engineUrls(want);
  for (var i = 0; i < urls.length; i++) {
    try {
      var m = await import(/* @vite-ignore */ urls[i]);
      var k = kindOf(m) || kindOf(m.default || {});
      if (k && (!want || k === want)) {
        return { mod: kindOf(m) ? m : m.default, kind: k, url: urls[i] };
      }
    } catch (e) { /* next candidate */ }
  }
  return null;
};

/* -------------------------------------------------------------- the studio */
var mkCanvas = function (w, h) {
  var host = document.getElementById('__forge_host');
  if (!host) {
    host = document.createElement('div');
    host.id = '__forge_host';
    /* Off-screen, not display:none — a hidden canvas stops rasterising and reads back black. */
    host.style.cssText = 'position:fixed;left:-20000px;top:0;width:1px;height:1px;overflow:visible;';
    document.body.appendChild(host);
  }
  host.innerHTML = '';
  var c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.style.width = w + 'px'; c.style.height = h + 'px';
  host.appendChild(c);
  return c;
};

var hexToRgb = function (hex) {
  var h = String(hex || '#1a1e26').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  var n = parseInt(h, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
};

/* The world, and it is not decoration.
   The first forge had three directional lights and no environment, and a `metalness: 1` blade
   rendered PURE BLACK — correctly, because a metal has no diffuse and takes its colour entirely
   from what it reflects, and there was nothing to reflect. Reading the code would never have
   shown that; the picture showed it immediately. Blender has a world for exactly this reason, so
   the forge gets one: a small equirect gradient, sky over ground, with one warm blob for a metal
   to catch. It lights the scene without ever being drawn — the backdrop stays the flat colour. */
var envCanvas = function () {
  var c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  var x = c.getContext('2d');
  var g = x.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0.00, '#93b8ec');
  g.addColorStop(0.46, '#e4ecf7');
  g.addColorStop(0.54, '#70757f');
  g.addColorStop(1.00, '#2b2e35');
  x.fillStyle = g;
  x.fillRect(0, 0, 256, 128);
  var s = x.createRadialGradient(72, 32, 2, 72, 32, 50);
  s.addColorStop(0, 'rgba(255,247,226,1)');
  s.addColorStop(1, 'rgba(255,247,226,0)');
  x.fillStyle = s;
  x.fillRect(0, 0, 256, 128);
  return c;
};

var buildThree = function (T, canvas, opts) {
  var bg = hexToRgb(opts.background);
  var renderer = new T.WebGLRenderer({ canvas: canvas, antialias: true,
                                       preserveDrawingBuffer: true, alpha: false });
  renderer.setPixelRatio(1);
  renderer.setSize(canvas.width, canvas.height, false);
  if (renderer.outputColorSpace !== undefined && T.SRGBColorSpace) {
    renderer.outputColorSpace = T.SRGBColorSpace;
  }
  var scene = new T.Scene();
  /* From the STRING, not from linear floats. three's colour management reads a hex or CSS string
     as sRGB and converts it to linear itself; handing it 0..1 components skips that step, so the
     output encoding then lightened it — `#1a1e26` was drawn as mid-grey. */
  try { scene.background = new T.Color(opts.background || '#1a1e26'); }
  catch (e) { scene.background = new T.Color(bg.r, bg.g, bg.b); }
  var camera = new T.PerspectiveCamera(38, canvas.width / canvas.height, 0.01, 10000);
  /* A three-point rig, not one light. One light gives a flat front and a black back, which is
     what makes a screenshot of a model unreadable. */
  var key = new T.DirectionalLight(0xffffff, 2.6); key.position.set(3, 5, 4);
  var fill = new T.DirectionalLight(0xbcd0ff, 0.9); fill.position.set(-4, 1.5, 3);
  var rim = new T.DirectionalLight(0xffe6c0, 1.6); rim.position.set(-2, 3, -5);
  var amb = new T.HemisphereLight(0xa8c4ff, 0x40332a, 0.7);
  scene.add(key); scene.add(fill); scene.add(rim); scene.add(amb);
  try {
    var pm = new T.PMREMGenerator(renderer);
    var eq = new T.CanvasTexture(envCanvas());
    eq.mapping = T.EquirectangularReflectionMapping;
    scene.environment = pm.fromEquirectangular(eq).texture;
    eq.dispose();
    pm.dispose();
  } catch (e) { /* an old three without PMREM still gets the three-point rig */ }
  var root = new T.Group(); root.name = 'forge-subject'; scene.add(root);
  var ground = null;
  if (opts.ground) {
    ground = new T.Mesh(new T.PlaneGeometry(1000, 1000),
                        new T.MeshStandardMaterial({ color: 0x2a2f38, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    scene.add(ground);
  }
  return { kind: 'three', T: T, renderer: renderer, scene: scene, camera: camera,
           root: root, ground: ground, canvas: canvas };
};

var buildPc = function (pc, canvas, opts) {
  var bg = hexToRgb(opts.background);
  var app = new pc.Application(canvas, {
    graphicsDeviceOptions: { preserveDrawingBuffer: true, antialias: true, alpha: false }
  });
  app.setCanvasFillMode(pc.FILLMODE_NONE);
  app.setCanvasResolution(pc.RESOLUTION_FIXED, canvas.width, canvas.height);
  app.scene.ambientLight = new pc.Color(0.22, 0.25, 0.30);
  var cam = new pc.Entity('forge-camera');
  cam.addComponent('camera', { clearColor: new pc.Color(bg.r, bg.g, bg.b), fov: 38,
                               nearClip: 0.01, farClip: 10000 });
  app.root.addChild(cam);
  var mkLight = function (name, colour, intensity, eul) {
    var e = new pc.Entity(name);
    e.addComponent('light', { type: 'directional', color: colour, intensity: intensity,
                              castShadows: false });
    e.setEulerAngles(eul[0], eul[1], eul[2]);
    app.root.addChild(e);
    return e;
  };
  mkLight('key', new pc.Color(1, 0.98, 0.94), 1.9, [-42, 38, 0]);
  mkLight('fill', new pc.Color(0.74, 0.82, 1), 0.7, [-14, -60, 0]);
  mkLight('rim', new pc.Color(1, 0.9, 0.75), 1.4, [-18, 190, 0]);
  try {
    var tex = new pc.Texture(app.graphicsDevice, {
      name: 'forge-env', width: 256, height: 128, format: pc.PIXELFORMAT_RGBA8,
      projection: pc.TEXTUREPROJECTION_EQUIRECT, mipmaps: false,
      addressU: pc.ADDRESS_REPEAT, addressV: pc.ADDRESS_CLAMP_TO_EDGE
    });
    tex.setSource(envCanvas());
    /* envAtlas only — deliberately NOT scene.skybox, so the world lights the asset without
       being drawn behind it and the backdrop stays the flat colour that was asked for. */
    app.scene.envAtlas = pc.EnvLighting.generateAtlas(pc.EnvLighting.generateLightingSource(tex));
    app.scene.skyboxIntensity = 1;
    /* In PlayCanvas `scene.envAtlas` both LIGHTS the scene and DRAWS as the sky — measured: the
       backdrop came back #dae5f6 instead of the #1a1e26 that was asked for, and setting
       `sky.node.enabled = false` was silently undone at render time. Dropping the skybox LAYER
       from this camera is the supported way to keep the lighting and lose the drawn sky. Three.js
       needs none of this: `scene.environment` and `scene.background` are already separate. */
    if (!opts.sky && pc.LAYERID_SKYBOX !== undefined) {
      var ll = (app.scene.layers && app.scene.layers.layerList) || [];
      var ids = [];
      for (var li = 0; li < ll.length; li++) {
        if (ll[li].id !== pc.LAYERID_SKYBOX) ids.push(ll[li].id);
      }
      if (ids.length) cam.camera.layers = ids;
    }
  } catch (e) { /* an engine build without EnvLighting still gets the three-point rig */ }
  var root = new pc.Entity('forge-subject');
  app.root.addChild(root);
  var ground = null;
  if (opts.ground) {
    ground = new pc.Entity('forge-ground');
    var gm = new pc.StandardMaterial();
    gm.diffuse = new pc.Color(0.16, 0.18, 0.22);
    gm.update();
    ground.addComponent('render', { type: 'plane', material: gm });
    ground.setLocalScale(1000, 1, 1000);
    app.root.addChild(ground);
  }
  /* Never app.start(): that begins a second animation loop beside the game's. The forge steps
     itself, one frame per view, so an idle forge costs nothing at all. */
  return { kind: 'playcanvas', pc: pc, app: app, camera: cam, root: root, ground: ground,
           canvas: canvas };
};

F.ensure = async function (opts) {
  opts = opts || {};
  var w = Math.max(64, Math.min(2048, opts.width || 640));
  var h = Math.max(64, Math.min(2048, opts.height || 480));
  var want = opts.engine || '';
  if (S && S.canvas && (S.canvas.width !== w || S.canvas.height !== h)) F.dispose();
  if (S && (!want || S.kind === want)) return { ok: true, engine: S.kind, reused: true };
  if (S) F.dispose();
  var got = await loadEngine(want);
  if (!got) {
    return { ok: false, engine: '',
             error: 'no three.js or PlayCanvas module could be loaded from this page. The forge ' +
                    'builds with the project\'s OWN engine, so the page has to have one — open ' +
                    'the game first, or point the forge at a page that loads the engine.' };
  }
  var canvas = mkCanvas(w, h);
  var o = { background: opts.background || '#1a1e26', ground: !!opts.ground, sky: !!opts.sky };
  S = got.kind === 'three' ? buildThree(got.mod, canvas, o) : buildPc(got.mod, canvas, o);
  S.opts = o;
  S.engineUrl = got.url;
  /* Sample the empty studio once. This is the only moment the backdrop is guaranteed to be the
     only thing on screen, and every later "is the subject clipped" check measures against it. */
  try {
    F.shot();
    var t = document.createElement('canvas');
    t.width = 1; t.height = 1;
    var xc = t.getContext('2d');
    xc.drawImage(canvas, 2, 2, 1, 1, 0, 0, 1, 1);
    var px = xc.getImageData(0, 0, 1, 1).data;
    S.bgPixel = [px[0], px[1], px[2]];
  } catch (e) {}
  return { ok: true, engine: S.kind, engine_url: String(got.url).split('/').pop(), reused: false,
           backdrop: S.bgPixel || null };
};

F.clear = function () {
  log = [];
  if (!S) return true;
  try {
    if (S.kind === 'three') {
      while (S.root.children.length) S.root.remove(S.root.children[0]);
    } else {
      var kids = S.root.children.slice();
      for (var i = 0; i < kids.length; i++) S.root.removeChild(kids[i]);
    }
    S.flat = null;
  } catch (e) {}
  return true;
};

F.dispose = function () {
  try {
    if (S && S.kind === 'three' && S.renderer) S.renderer.dispose();
    if (S && S.kind === 'playcanvas' && S.app) S.app.destroy();
  } catch (e) {}
  var host = document.getElementById('__forge_host');
  if (host && host.parentNode) host.parentNode.removeChild(host);
  S = null;
  return true;
};

/* --------------------------------------------------------------- the subject
   `add` takes whatever the agent's code made. A mesh, an entity, an array of them — or a canvas
   or a texture, because half of this project's assets are procedural TEXTURES, and a normal map
   shown as a lit quad tells you nothing about the normal map. */
var asFlat = function (v) {
  try {
    if (!v) return null;
    if (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) return v;
    if (typeof HTMLImageElement !== 'undefined' && v instanceof HTMLImageElement) return v;
    if (typeof ImageBitmap !== 'undefined' && v instanceof ImageBitmap) return v;
    if (typeof ImageData !== 'undefined' && v instanceof ImageData) return v;
    /* three.js Texture / PlayCanvas Texture wrapping one of the above */
    var src = v.image || (v.getSource && v.getSource()) || v._levels && v._levels[0];
    if (src && (src.width || src.videoWidth)) return src;
  } catch (e) {}
  return null;
};

/* The parameters of the current run. A procedural asset IS its parameters — blade width, segment
   count, taper — and the way to choose one is to see the neighbours beside it, not to render a
   guess, look, edit the number, and render another guess a minute later. */
F.params = {};

F.ctx = function () {
  return {
    params: F.params,
    pc: S && S.kind === 'playcanvas' ? S.pc : undefined,
    THREE: S && S.kind === 'three' ? S.T : undefined,
    engine: S ? S.kind : '',
    app: S && S.app,
    device: S && S.app && S.app.graphicsDevice,
    renderer: S && S.renderer,
    scene: S && (S.scene || (S.app && S.app.scene)),
    camera: S && S.camera,
    root: S && S.root,
    forge: F,
    log: function () {
      try { log.push(Array.prototype.map.call(arguments, String).join(' ').slice(0, 400)); }
      catch (e) {}
    },
    clear: F.clear,
    add: function (thing) {
      if (!S || thing == null) return thing;
      var many = Array.isArray(thing) ? thing : [thing];
      for (var i = 0; i < many.length; i++) {
        var t = many[i];
        if (t == null) continue;
        var flat = asFlat(t);
        if (flat) { S.flat = flat; continue; }
        try {
          if (S.kind === 'three') {
            /* A bare Geometry or Material is a common thing to hand over; wrap it so it shows. */
            if (t.isBufferGeometry) {
              t = new S.T.Mesh(t, new S.T.MeshStandardMaterial({ color: 0xb9c3d0, roughness: 0.55,
                                                                 metalness: 0.05 }));
            } else if (t.isMaterial) {
              t = new S.T.Mesh(new S.T.SphereGeometry(1, 48, 32), t);
            }
            S.root.add(t);
          } else {
            if (t instanceof S.pc.Mesh) {
              var mi = new S.pc.MeshInstance(t, new S.pc.StandardMaterial());
              var e = new S.pc.Entity('mesh');
              e.addComponent('render', { meshInstances: [mi] });
              t = e;
            } else if (t instanceof S.pc.StandardMaterial) {
              var e2 = new S.pc.Entity('material');
              e2.addComponent('render', { type: 'sphere', material: t });
              t = e2;
            }
            S.root.addChild(t);
          }
        } catch (err) { log.push('add failed: ' + String(err).slice(0, 200)); }
      }
      return thing;
    }
  };
};

/* ------------------------------------------------------------------ framing
   The bounding box is the whole trick. Without it every asset is either a speck or clipped, and
   two runs of the same code never frame the same way, so nothing can be compared. */
var bounds = function (only) {
  if (!S) return null;
  try {
    if (S.kind === 'three') {
      var box = new S.T.Box3();
      if (only && only.length) {
        for (var oi = 0; oi < only.length; oi++) box.expandByObject(only[oi]);
      } else {
        box.setFromObject(S.root);
      }
      if (box.isEmpty()) return null;
      var c = box.getCenter(new S.T.Vector3()), sz = box.getSize(new S.T.Vector3());
      return { c: [c.x, c.y, c.z], size: [sz.x, sz.y, sz.z],
               radius: Math.max(0.0001, box.getSize(new S.T.Vector3()).length() / 2) };
    }
    var mins = [1e9, 1e9, 1e9], maxs = [-1e9, -1e9, -1e9], any = false;
    var walk = function (e) {
      var mi = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
      for (var i = 0; i < mi.length; i++) {
        var a = mi[i].aabb;
        if (!a) continue;
        var lo = [a.center.x - a.halfExtents.x, a.center.y - a.halfExtents.y,
                  a.center.z - a.halfExtents.z];
        var hi = [a.center.x + a.halfExtents.x, a.center.y + a.halfExtents.y,
                  a.center.z + a.halfExtents.z];
        for (var k = 0; k < 3; k++) {
          if (lo[k] < mins[k]) mins[k] = lo[k];
          if (hi[k] > maxs[k]) maxs[k] = hi[k];
        }
        any = true;
      }
      var kids = e.children || [];
      for (var j = 0; j < kids.length; j++) walk(kids[j]);
    };
    if (only && only.length) { for (var wi = 0; wi < only.length; wi++) walk(only[wi]); }
    else walk(S.root);
    if (!any) return null;
    var ctr = [(mins[0] + maxs[0]) / 2, (mins[1] + maxs[1]) / 2, (mins[2] + maxs[2]) / 2];
    var size = [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]];
    var rad = Math.max(0.0001, Math.sqrt(size[0] * size[0] + size[1] * size[1] +
                                         size[2] * size[2]) / 2);
    return { c: ctr, size: size, radius: rad };
  } catch (e) { return null; }
};
F.bounds = bounds;

/* ------------------------------------------------------------------- parts
   THE FRAMING DECIDES WHAT GETS JUDGED, and nobody was told which parts it had priced out.
   Every view fits the WHOLE subject, so a claw on a three-unit creature lands on about ten
   pixels. An agent looks, sees nothing wrong at ten pixels, and moves on -- and then the claws
   point the wrong way in the finished asset, having passed twelve inspections. Measured on the
   real run: the claws and the sail's rib grooves were the two things that came out worst, and
   both were the two smallest features on the sheet.

   So: measure each part IN PIXELS, in the framing that was actually rendered, and say which ones
   were too small to have been seen. A number nobody can act on is worse than no number, so this
   also names them, which is exactly what `focus` then takes. */
var nameOf = function (o) {
  var n = (o && o.name) || '';
  if (n) return n;
  var m = o && (Array.isArray(o.material) ? o.material[0] : o.material);
  return (m && m.name) || '';
};

/* Case-insensitive substring, against the object's own name AND its material's, because an agent
   names one or the other and hardly ever both. */
var pick = function (want) {
  var q = String(want || '').toLowerCase().trim();
  var hits = [];
  if (!S || !q) return hits;
  if (S.kind === 'three') {
    S.root.traverse(function (o) {
      if (o === S.root) return;
      if (!(o.isMesh || o.isPoints || o.isLine)) return;
      var mats = Array.isArray(o.material) ? o.material : [o.material];
      var mn = '';
      for (var i = 0; i < mats.length; i++) mn += ' ' + ((mats[i] && mats[i].name) || '');
      if (String(o.name || '').toLowerCase().indexOf(q) >= 0 ||
          mn.toLowerCase().indexOf(q) >= 0) hits.push(o);
    });
    return hits;
  }
  var walk = function (e) {
    if (e !== S.root && String(e.name || '').toLowerCase().indexOf(q) >= 0) hits.push(e);
    var kids = e.children || [];
    for (var j = 0; j < kids.length; j++) walk(kids[j]);
  };
  walk(S.root);
  return hits;
};
F.pick = function (q) { return pick(q).length; };

/* World point -> pixel, in whatever camera is set right now. Returns null behind the camera. */
var toPx = function (x, y, z) {
  try {
    if (S.kind === 'three') {
      var v = new S.T.Vector3(x, y, z).project(S.camera);
      if (v.z > 1) return null;
      return [(v.x * 0.5 + 0.5) * S.canvas.width, (0.5 - v.y * 0.5) * S.canvas.height];
    }
    var pp = S.camera.camera.worldToScreen(new S.pc.Vec3(x, y, z));
    return [pp.x, pp.y];
  } catch (e) { return null; }
};

/* The screen rectangle of a world box, from its eight corners. */
var pxBox = function (c, size) {
  var lo = null, hi = null;
  for (var i = 0; i < 8; i++) {
    var pt = toPx(c[0] + (i & 1 ? 0.5 : -0.5) * size[0],
                  c[1] + (i & 2 ? 0.5 : -0.5) * size[1],
                  c[2] + (i & 4 ? 0.5 : -0.5) * size[2]);
    if (!pt) continue;
    if (!lo) { lo = [pt[0], pt[1]]; hi = [pt[0], pt[1]]; continue; }
    lo[0] = Math.min(lo[0], pt[0]); lo[1] = Math.min(lo[1], pt[1]);
    hi[0] = Math.max(hi[0], pt[0]); hi[1] = Math.max(hi[1], pt[1]);
  }
  if (!lo) return null;
  return [Math.round(hi[0] - lo[0]), Math.round(hi[1] - lo[1])];
};

/* EVERY MESH, measured on its own, before anything is grouped.
   The first version grouped by name and then measured, and it got both of its two answers wrong.
   "claw" reported 101px, because that is the box around all TWELVE claws -- while one claw, the
   thing you actually have to look at, is twelve. And the stance reported one footprint, because
   "skin" is twenty-nine meshes and the box around all of them has a single centre. Group after
   measuring, never before. */
var meshBoxes = function () {
  var rows = [];
  if (!S || S.flat) return rows;
  try {
    if (S.kind === 'three') {
      S.root.traverse(function (o) {
        if (!(o.isMesh || o.isPoints || o.isLine)) return;
        var g = o.geometry, tri = 0;
        if (g && g.index) tri = g.index.count / 3;
        else if (g && g.attributes && g.attributes.position) tri = g.attributes.position.count / 3;
        var b = new S.T.Box3().setFromObject(o);
        if (b.isEmpty()) return;
        rows.push({ name: nameOf(o) || '(unnamed)', tris: tri,
                    lo: [b.min.x, b.min.y, b.min.z], hi: [b.max.x, b.max.y, b.max.z] });
      });
      return rows;
    }
    var walk = function (e) {
      var mi = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
      for (var i = 0; i < mi.length; i++) {
        var a = mi[i].aabb;
        if (!a) continue;
        var pr = mi[i].mesh && mi[i].mesh.primitive && mi[i].mesh.primitive[0];
        rows.push({ name: e.name || '(unnamed)', tris: pr && pr.count ? pr.count / 3 : 0,
                    lo: [a.center.x - a.halfExtents.x, a.center.y - a.halfExtents.y,
                         a.center.z - a.halfExtents.z],
                    hi: [a.center.x + a.halfExtents.x, a.center.y + a.halfExtents.y,
                         a.center.z + a.halfExtents.z] });
      }
      var kids = e.children || [];
      for (var j = 0; j < kids.length; j++) walk(kids[j]);
    };
    walk(S.root);
  } catch (e) { /* a measurement must never cost the picture */ }
  return rows;
};

var boxPx = function (r) {
  var c = [(r.lo[0] + r.hi[0]) / 2, (r.lo[1] + r.hi[1]) / 2, (r.lo[2] + r.hi[2]) / 2];
  return pxBox(c, [r.hi[0] - r.lo[0], r.hi[1] - r.lo[1], r.hi[2] - r.lo[2]]);
};

var median = function (a) {
  if (!a.length) return 0;
  var b = a.slice().sort(function (x, y) { return x - y; });
  return b[Math.floor(b.length / 2)];
};

/* One row per NAME for reading, but every number in it comes from the per-mesh measurements.
   `px` is the size of ONE of them -- the question is always "can I see a claw", never "can I see
   the region all the claws occupy". `px_span` keeps the other number for when it is wanted. */
F.parts = function () {
  var rows = meshBoxes();
  var by = {}, order = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], e = by[r.name];
    if (!e) { e = by[r.name] = { name: r.name, meshes: 0, tris: 0, lo: null, hi: null, each: [] };
              order.push(e); }
    e.meshes++;
    e.tris += r.tris;
    var pb = boxPx(r);
    if (pb) e.each.push(Math.max(pb[0], pb[1]));
    if (!e.lo) { e.lo = r.lo.slice(); e.hi = r.hi.slice(); }
    else {
      for (var k = 0; k < 3; k++) {
        e.lo[k] = Math.min(e.lo[k], r.lo[k]);
        e.hi[k] = Math.max(e.hi[k], r.hi[k]);
      }
    }
  }
  var out = [];
  for (var j = 0; j < order.length; j++) {
    var g = order[j];
    var row = { name: g.name, meshes: g.meshes, tris: Math.round(g.tris) };
    if (g.lo) {
      var sz = [g.hi[0] - g.lo[0], g.hi[1] - g.lo[1], g.hi[2] - g.lo[2]];
      row.size = [r3(sz[0]), r3(sz[1]), r3(sz[2])];
      row.min_y = r3(g.lo[1]);
      var span = pxBox([(g.lo[0] + g.hi[0]) / 2, (g.lo[1] + g.hi[1]) / 2,
                        (g.lo[2] + g.hi[2]) / 2], sz);
      if (span) row.px_span = span;
    }
    if (g.each.length) row.px = median(g.each);
    out.push(row);
  }
  out.sort(function (a, b) { return (b.tris || 0) - (a.tris || 0); });
  return out.slice(0, 40);
};

/* ------------------------------------------------------------------- stance
   What touches the floor, and where. The tool cannot know what pose the reference is in -- that
   would take reading the picture -- but it can state OURS exactly, beside it. A creature the
   reference holds up on two legs, built as a flat four-point quadruped, is then a difference you
   cannot miss rather than one you have to notice. */
/* ------------------------------------------------------------------- where
   WHERE EACH PART SITS IN THE FRAME, in the same 0..1 coordinates the reference panel is ruled
   with. This is the number that was missing, and its absence is measurable: an agent moved a
   diamond inset off centre between two shots of the same chest and had no way to know, because
   the only thing it could read about that diamond was that it was 34 pixels wide.

   `px` says whether a part can be SEEN. This says whether it is in the RIGHT PLACE. They are
   different questions and the second one is the one that decides whether a thing reads as the
   thing it is copying.

   Coordinates are the picture's own: x from 0 at the left edge to 1 at the right, y from 0 at
   the TOP to 1 at the bottom, so they can be read straight off the ruled reference and
   subtracted. Measured against whatever camera is set right now, so the caller has to say which
   view it framed -- and `F.view` returns that name. */
F.where = function () {
  var out = [];
  if (!S || S.flat || !S.canvas) return out;
  var W = S.canvas.width || 1, H = S.canvas.height || 1;
  var rows = meshBoxes();
  var by = {}, order = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i], e = by[r.name];
    if (!e) { e = by[r.name] = { name: r.name, n: 0, tris: 0, lo: null, hi: null }; order.push(e); }
    e.n++;
    e.tris += r.tris || 0;
    /* The screen box of every mesh with this name, merged. A row of four planks is one entry
       spanning all four, which is what "where are the planks" means. */
    for (var c = 0; c < 8; c++) {
      var pt = toPx(c & 1 ? r.hi[0] : r.lo[0], c & 2 ? r.hi[1] : r.lo[1], c & 4 ? r.hi[2] : r.lo[2]);
      if (!pt) continue;
      if (!e.lo) { e.lo = [pt[0], pt[1]]; e.hi = [pt[0], pt[1]]; continue; }
      e.lo[0] = Math.min(e.lo[0], pt[0]); e.lo[1] = Math.min(e.lo[1], pt[1]);
      e.hi[0] = Math.max(e.hi[0], pt[0]); e.hi[1] = Math.max(e.hi[1], pt[1]);
    }
  }
  for (var j = 0; j < order.length; j++) {
    var g = order[j];
    if (!g.lo) continue;
    var x0 = g.lo[0] / W, x1 = g.hi[0] / W, y0 = g.lo[1] / H, y1 = g.hi[1] / H;
    out.push({
      name: g.name, meshes: g.n, tris: Math.round(g.tris),
      box: [r3(x0), r3(y0), r3(x1), r3(y1)],
      at: [r3((x0 + x1) / 2), r3((y0 + y1) / 2)],
      size: [r3(x1 - x0), r3(y1 - y0)],
    });
  }
  /* Left to right, then top to bottom: the order a person reads a picture in, so the list can be
     compared against the reference by eye without sorting it first. */
  out.sort(function (a, b) { return (a.at[0] - b.at[0]) || (a.at[1] - b.at[1]); });
  return out.slice(0, 60);
};

F.stance = function () {
  var out = { contacts: [], count: 0, front: 0, rear: 0, meshes_touching: 0 };
  var b = bounds();
  if (!S || !b || S.flat) return out;
  var rows = meshBoxes();
  if (!rows.length) return out;
  var floor = 1e9;
  for (var i = 0; i < rows.length; i++) floor = Math.min(floor, rows[i].lo[1]);
  /* A tolerance in the subject's own scale: a foot on the floor and a foot 2% of the body above
     it are the same thing, and a fixed epsilon is wrong at every other scale. */
  var tol = Math.max(1e-4, b.size[1] * 0.02);
  out.floor = r3(floor);
  out.tolerance = r3(tol);
  /* Distinct FOOTPRINTS, clustered in the ground plane. Six meshes on one foot is one contact,
     and it was reporting six. */
  var near = Math.max(1e-4, Math.max(b.size[0], b.size[2]) * 0.12);
  var clusters = [];
  for (var j = 0; j < rows.length; j++) {
    var r = rows[j];
    if (r.lo[1] > floor + tol) continue;
    var x = (r.lo[0] + r.hi[0]) / 2, z = (r.lo[2] + r.hi[2]) / 2;
    var got = null;
    for (var m = 0; m < clusters.length; m++) {
      var dx = clusters[m].x - x, dz = clusters[m].z - z;
      if (Math.sqrt(dx * dx + dz * dz) <= near) { got = clusters[m]; break; }
    }
    if (!got) {
      got = { x: x, z: z, n: 0, names: [] };
      clusters.push(got);
    }
    got.n++;
    if (got.names.indexOf(r.name) < 0 && got.names.length < 4) got.names.push(r.name);
  }
  for (var c = 0; c < clusters.length; c++) {
    var k = clusters[c];
    /* The forge asks for the subject to face -Z, so a contact in front of the centre is a FRONT
       foot. Stated rather than assumed silently, because it is the one convention here that a
       differently-oriented asset would break. */
    var side = (k.z < b.c[2] ? 'front' : 'rear') + (k.x < b.c[0] ? '-left' : '-right');
    out.contacts.push({ at: [r3(k.x), r3(k.z)], side: side, meshes: k.n,
                        names: k.names.join('+') });
    if (k.z < b.c[2]) out.front++; else out.rear++;
  }
  out.count = out.contacts.length;              /* distinct spots, not distinct meshes */
  var touching = 0;
  for (var t = 0; t < clusters.length; t++) touching += clusters[t].n;
  out.meshes_touching = touching;
  return out;
};

var DIRS = {
  '3q': [1, 0.62, 1.15], front: [0, 0, 1], back: [0, 0, -1], side: [1, 0, 0],
  left: [-1, 0, 0], top: [0, 1, 0.0001], bottom: [0, -1, 0.0001],
  low: [0.8, -0.32, 1], hero: [0.55, 0.28, 1], back3q: [-1, 0.5, -1]
};

/* Where every corner of the subject lands on screen. 1.0 is exactly the frame edge.
   A bounding SPHERE and a fixed margin is the usual way to frame, and it is what crops assets:
   the sphere fits, the silhouette does not, and a crest or a foot leaves the frame. Asking the
   engine to project the eight bounding-box corners gives the real answer instead. */
var worstNdc = function (b) {
  if (!b) b = bounds();
  if (!b) return 0;
  var worst = 0;
  try {
    for (var i = 0; i < 8; i++) {
      var x = b.c[0] + (i & 1 ? 0.5 : -0.5) * b.size[0];
      var y = b.c[1] + (i & 2 ? 0.5 : -0.5) * b.size[1];
      var z = b.c[2] + (i & 4 ? 0.5 : -0.5) * b.size[2];
      if (S.kind === 'three') {
        var v = new S.T.Vector3(x, y, z).project(S.camera);
        if (v.z > 1) return 99;                       /* behind the camera: back off hard */
        worst = Math.max(worst, Math.abs(v.x), Math.abs(v.y));
      } else {
        var p = S.camera.camera.worldToScreen(new S.pc.Vec3(x, y, z));
        worst = Math.max(worst,
                         Math.abs(p.x / S.canvas.width * 2 - 1),
                         Math.abs(p.y / S.canvas.height * 2 - 1));
      }
    }
  } catch (e) { return 0; }
  return worst;
};

/* The last word, because a bounding box can under-report — a skinned mesh, a particle system or
   a shader that displaces vertices all draw outside it. So after framing, LOOK: if the subject
   touches the border of the actual rendered pixels, back off and render again. */
var touchesBorder = function () {
  try {
    if (S.opts.ground || S.opts.sky) return false;    /* the backdrop legitimately fills the edge */
    var n = 96;
    var t = document.createElement('canvas');
    t.width = n; t.height = n;
    var x = t.getContext('2d');
    x.drawImage(S.canvas, 0, 0, n, n);
    var d = x.getImageData(0, 0, n, n).data;
    /* The MEASURED backdrop, not the nominal one. three.js encodes its output to sRGB, so the
       pixel it draws for `#1a1e26` is not `#1a1e26` — comparing against the hex reported every
       border pixel as the subject and every asset as clipped. Sampled once from an empty studio,
       this is right whatever the renderer does to colour. */
    var bg = S.bgPixel || (function () {
      var c = hexToRgb(S.opts.background);
      return [c.r * 255, c.g * 255, c.b * 255];
    })();
    var br = bg[0], bgc = bg[1], bb = bg[2];
    var hit = function (px, py) {
      var i = (py * n + px) * 4;
      return Math.abs(d[i] - br) + Math.abs(d[i + 1] - bgc) + Math.abs(d[i + 2] - bb) > 26;
    };
    for (var k = 0; k < n; k++) {
      if (hit(k, 0) || hit(k, n - 1) || hit(0, k) || hit(n - 1, k)) return true;
    }
  } catch (e) {}
  return false;
};

/* `hold` fixes the distance to a radius the caller chose, instead of fitting this subject.
   A sweep is the reason. Framed independently, a blade 60% wider is drawn the same size as a
   narrow one and the panels compare nothing — the only thing being varied is the thing the
   framing cancels out. One radius for the whole set, and the difference is what you see. */
/* A NAMED PRESET IS A CONVENIENCE. IT MUST NEVER BE THE LIMIT.
   Ten names cannot contain the angle a particular photograph was taken from, and an agent asked
   to match a picture needs exactly that angle. So a view is either a preset name or a spec:

     az=35            spin around the subject; 0 looks at its front (+Z), 90 at its right side
     az=35,el=12      and lift the camera 12 degrees above the horizon
     az=35,el=12,zoom=2   fill twice as much of the panel with it

   zoom divides the framing margin, so zoom=3 is a close-up of the whole subject rather than of
   one named part -- `focus` is still the right tool when the part has a name. */
var dirOf = function (name) {
  var s = String(name || '');
  if (s.indexOf('=') < 0) return { d: DIRS[s] || DIRS['3q'], zoom: 1 };
  var az = 0, el = 0, zoom = 1;
  s.split(/[,;\s]+/).forEach(function (kv) {
    var p = kv.split('=');
    if (p.length !== 2) return;
    var k = p[0].trim().toLowerCase(), v = parseFloat(p[1]);
    if (!isFinite(v)) return;
    if (k === 'az' || k === 'azimuth') az = v;
    else if (k === 'el' || k === 'elev' || k === 'elevation') el = v;
    else if (k === 'zoom' || k === 'z') zoom = v;
  });
  var a = az * Math.PI / 180;
  var e = Math.max(-89, Math.min(89, el)) * Math.PI / 180;
  return { d: [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)],
           zoom: zoom > 0 ? Math.max(0.15, Math.min(20, zoom)) : 1 };
};

F.view = function (name, margin, hold, focus) {
  if (!S) return '';
  /* WHICH WAY WE ARE LOOKING, kept. Nothing else in the forge stored it, so `look` had no angle
     to orbit from and the Engine window had no camera to follow. */
  S.view = String(name || '3q');
  S.margin = margin || 1.06;
  S.focus = focus ? (Array.isArray(focus) ? focus.slice() : [focus]) : null;
  /* Framing a PART is the whole answer to "I could not see the claws". The camera fits that
     object's own box, so a ten-pixel detail becomes five hundred, and everything else is allowed
     to leave the frame -- which is why the border check below is skipped when focused. */
  var only = focus ? pick(focus) : null;
  if (focus && (!only || !only.length)) { S.framed = 'no-such-part'; return F.shot(); }
  var b = bounds(only && only.length ? only : null);
  var aim = dirOf(name);
  var d = aim.d;
  var len = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) || 1;
  var fov = 38 * Math.PI / 180;
  var m = (margin || 1.35) / aim.zoom;
  S.framed = 'no-subject';
  if (b && hold > 0) {
    b = { c: b.c, size: b.size, radius: hold };
  }
  if (b) {
    var dist = (b.radius / Math.tan(fov / 2)) * m;
    var place = function () {
      var px = b.c[0] + d[0] / len * dist,
          py = b.c[1] + d[1] / len * dist,
          pz = b.c[2] + d[2] / len * dist;
      if (S.kind === 'three') {
        S.camera.position.set(px, py, pz);
        S.camera.lookAt(b.c[0], b.c[1], b.c[2]);
        S.camera.near = Math.max(0.001, dist - b.radius * 4);
        S.camera.far = dist + b.radius * 8;
        S.camera.updateProjectionMatrix();
        S.camera.updateMatrixWorld(true);
        if (S.ground) S.ground.position.y = b.c[1] - b.size[1] / 2;
      } else {
        S.camera.setPosition(px, py, pz);
        S.camera.lookAt(b.c[0], b.c[1], b.c[2]);
        S.camera.camera.nearClip = Math.max(0.001, dist - b.radius * 4);
        S.camera.camera.farClip = dist + b.radius * 8;
        if (S.ground) S.ground.setPosition(b.c[0], b.c[1] - b.size[1] / 2, b.c[2]);
      }
    };
    var SAFE = 0.88;                       /* keep a visible gap, not a hairline */
    place();
    if (only && only.length) {
      for (var fp = 0; fp < 5; fp++) {
        F.shot();
        var fw = worstNdc(b);
        if (fw <= SAFE) break;
        dist *= Math.min(4, fw / SAFE) * 1.03;
        place();
      }
      S.framed = 'focus';
      return F.shot();                     /* the rest of the body SHOULD cross the border */
    }
    // A held frame is deliberate: refitting it would undo the comparison it exists for. The
    // caller sized it from the WIDEST member of the set, so nothing clips.
    if (hold > 0) { S.framed = 'held'; return F.shot(); }
    /* SO IS A ZOOM. The two loops below exist to guarantee that nothing is ever cropped by
       accident, and they would quietly undo a crop that was asked for on purpose. Someone who
       wrote zoom=2.2 wants the frame filled and the edges cut. */
    if (aim.zoom > 1.001) { S.framed = 'zoom'; return F.shot(); }
    for (var pass = 0; pass < 5; pass++) {
      F.shot();                            /* the projection needs current matrices */
      var w = worstNdc();
      if (w <= SAFE) break;
      dist *= Math.min(4, w / SAFE) * 1.03;
      place();
    }
    S.framed = 'fit';
    for (var back = 0; back < 3; back++) {
      F.shot();
      if (!touchesBorder()) break;
      dist *= 1.22;
      place();
      S.framed = 'widened';
    }
    if (touchesBorder()) S.framed = 'still-clipped';
  }
  return F.shot();
};

/* A flat subject bypasses the 3D pass entirely: a checkerboard, then the image on top at its own
   aspect. That is the only way to see whether a generated texture has the alpha it claims. */
var drawFlat = function (img) {
  var c = S.canvas, x = c.getContext('2d');
  if (!x) {
    var c2 = document.createElement('canvas');
    c2.width = c.width; c2.height = c.height;
    x = c2.getContext('2d');
    c = c2;
  }
  var W = c.width, H = c.height, sq = 16;
  for (var yy = 0; yy < H; yy += sq) {
    for (var xx = 0; xx < W; xx += sq) {
      x.fillStyle = ((xx / sq + yy / sq) % 2) ? '#2b3038' : '#232830';
      x.fillRect(xx, yy, sq, sq);
    }
  }
  var iw = img.width || img.videoWidth || 1, ih = img.height || img.videoHeight || 1;
  var s = Math.min(W / iw, H / ih) * 0.92;
  var dw = iw * s, dh = ih * s;
  try {
    if (typeof ImageData !== 'undefined' && img instanceof ImageData) {
      var tmp = document.createElement('canvas');
      tmp.width = iw; tmp.height = ih;
      tmp.getContext('2d').putImageData(img, 0, 0);
      img = tmp;
    }
    x.imageSmoothingEnabled = s < 2;      /* pixel art must stay crisp when magnified */
    x.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } catch (e) {
    x.fillStyle = '#ff5555';
    x.fillText('could not draw: ' + String(e).slice(0, 60), 8, 20);
  }
  return c.toDataURL('image/png');
};

F.shot = function () {
  if (!S) return '';
  try {
    if (S.flat) return drawFlat(S.flat);
    if (S.kind === 'three') {
      S.renderer.render(S.scene, S.camera);
    } else {
      /* One deliberate step, then one render. No animation loop is ever started. */
      S.app.update(1 / 60);
      S.app.render();
    }
    return S.canvas.toDataURL('image/png');
  } catch (e) {
    return 'error:' + String(e).slice(0, 300);
  }
};

/* ------------------------------------------------------------------ passes
   The two views that judge an asset rather than admire it.

   SILHOUETTE is the readability test a game asset lives or dies by: at 96px on a busy screen the
   player sees an outline and nothing else, and a shape that only reads because of its colours does
   not read. WIREFRAME shows the topology that a triangle count only hints at — 7,000 triangles
   spent well and 7,000 spent on a hidden cylinder cap look identical in the numbers. */
var passState = null;

F.clearPass = function () {
  if (!S || !passState) return true;
  try {
    if (passState.kind === 'three') {
      S.scene.overrideMaterial = passState.override || null;
      if (passState.bg !== undefined) S.scene.background = passState.bg;
      if (passState.mat && passState.mat.dispose) passState.mat.dispose();
    } else {
      for (var i = 0; i < passState.saved.length; i++) {
        var r = passState.saved[i];
        r.mi.material = r.m;
        r.mi.renderStyle = r.rs;
      }
      if (passState.clear) S.camera.camera.clearColor = passState.clear;
    }
    if (S.ground && passState.floor !== null && passState.floor !== undefined) {
      if (S.kind === 'three') S.ground.visible = passState.floor;
      else S.ground.enabled = passState.floor;
    }
  } catch (e) {}
  passState = null;
  return true;
};

/* A matcap, drawn rather than loaded. A sphere lit from the upper left, baked into a texture
   the material samples by view-space normal. It reads FORM better than a lit render for the same
   reason a clay model does: colour and lighting stop competing with shape, and every version of
   the asset is shaded identically so two of them can be compared. */
var matcapTexture = function (T) {
  var n = 256;
  var c = document.createElement('canvas');
  c.width = n; c.height = n;
  var x = c.getContext('2d');
  x.fillStyle = '#0d1015';
  x.fillRect(0, 0, n, n);
  var g = x.createRadialGradient(n * 0.36, n * 0.30, n * 0.04, n * 0.5, n * 0.5, n * 0.52);
  g.addColorStop(0.00, '#ffffff');
  g.addColorStop(0.28, '#d3dae4');
  g.addColorStop(0.62, '#7d8794');
  g.addColorStop(0.88, '#3c434e');
  g.addColorStop(1.00, '#20252d');
  x.fillStyle = g;
  x.beginPath();
  x.arc(n / 2, n / 2, n / 2 - 1, 0, Math.PI * 2);
  x.fill();
  var t = new T.CanvasTexture(c);
  if (T.SRGBColorSpace) t.colorSpace = T.SRGBColorSpace;
  return t;
};

/* Face orientation, exactly as Blender draws it: a face pointing AT the camera is blue, one
   pointing away is red. Not decoration. A previous asset here shipped with its winding inverted
   on every path whose z descended -- the head and jaw were built inside out -- and it was only
   caught by running a signed-volume check in Node afterwards. In this pass it would have been a
   red creature, in a picture, in one look. `gl_FrontFacing` is the whole trick, and it needs a
   shader because no stock material exposes it. */
var facesMaterial = function (T) {
  return new T.ShaderMaterial({
    side: T.DoubleSide,
    vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
    fragmentShader:
      'void main(){gl_FragColor=gl_FrontFacing?vec4(0.16,0.42,0.86,1.0):vec4(0.90,0.16,0.13,1.0);}'
  });
};

F.setPass = function (name) {
  if (!S) return false;
  F.clearPass();
  if (!name || name === 'beauty') return true;
  /* THE FLOOR IS NOT PART OF THE SUBJECT, in any pass. The silhouette override paints every
     mesh in the scene black, the floor plane included, so a silhouette taken over a floor is a
     silhouette of a rectangle. It is also what the overlap score is measured on, which is how an
     agent read "every band exactly 510 pixels" and lost a shot working out why. The same is true
     of wireframe and the rest: nobody inspects the topology of the backdrop. Hidden for the pass
     and put back by clearPass. */
  var floorWas = null;
  if (S.ground) {
    if (S.kind === 'three') { floorWas = S.ground.visible; S.ground.visible = false; }
    else { floorWas = S.ground.enabled; S.ground.enabled = false; }
  }
  try {
    if (S.kind === 'three') {
      var T = S.T;
      var mat = name === 'wireframe'
        ? new T.MeshBasicMaterial({ color: 0x8fd0ff, wireframe: true })
        : name === 'normals' ? new T.MeshNormalMaterial()
        : name === 'faces' ? facesMaterial(T)
        : name === 'matcap' ? new T.MeshMatcapMaterial({ matcap: matcapTexture(T) })
        : new T.MeshBasicMaterial({ color: 0x000000 });
      passState = { kind: 'three', override: S.scene.overrideMaterial,
                    bg: S.scene.background, mat: mat, floor: floorWas };
      S.scene.overrideMaterial = mat;
      if (name === 'silhouette') S.scene.background = new T.Color(0xf2f4f8);
    } else {
      var saved = [];
      var walk = function (e) {
        var mi = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
        for (var i = 0; i < mi.length; i++) {
          saved.push({ mi: mi[i], m: mi[i].material, rs: mi[i].renderStyle });
        }
        var kids = e.children || [];
        for (var j = 0; j < kids.length; j++) walk(kids[j]);
      };
      walk(S.root);
      if (name === 'faces' || name === 'matcap') return false;   /* three.js only; say so */
      var pm = new S.pc.StandardMaterial();
      pm.useLighting = false;                       /* flat: a silhouette must not be shaded */
      var c = name === 'silhouette' ? new S.pc.Color(0.02, 0.03, 0.05)
                                    : new S.pc.Color(0.56, 0.82, 1);
      pm.diffuse = c;
      pm.emissive = c;
      pm.update();
      var keep = S.camera.camera.clearColor.clone();
      for (var k = 0; k < saved.length; k++) {
        saved[k].mi.material = pm;
        if (name === 'wireframe' && S.pc.RENDERSTYLE_WIREFRAME !== undefined) {
          saved[k].mi.renderStyle = S.pc.RENDERSTYLE_WIREFRAME;
        }
      }
      if (name === 'silhouette') S.camera.camera.clearColor = new S.pc.Color(0.95, 0.96, 0.97);
      passState = { kind: 'pc', saved: saved, clear: keep, mat: pm, floor: floorWas };
    }
  } catch (e) {
    /* Put the floor back by hand: passState was never set, so clearPass has nothing to undo. */
    if (S.ground && floorWas !== null) {
      if (S.kind === 'three') S.ground.visible = floorWas; else S.ground.enabled = floorWas;
    }
    return false;
  }
  return true;
};

/* Turn the SUBJECT, not the camera. The framing is computed from the bounding sphere, which does
   not change as the thing rotates — so one framing holds for every step and nothing clips or
   drifts between frames of a turntable. */
F.turn = function (deg) {
  if (!S) return false;
  try {
    if (S.kind === 'three') S.root.rotation.y = (deg || 0) * Math.PI / 180;
    else S.root.setLocalEulerAngles(0, deg || 0, 0);
  } catch (e) { return false; }
  return true;
};

/* HOW THE BODY IS BUILT, AS A NUMBER.
   A creature that has to read as one soft skin is a different object from a pile of primitives
   that intersect, and in a lit render at 400px the difference is invisible until it is too late
   to change method. Two meshes whose boxes overlap are not necessarily a fault -- an eye sits
   inside a head on purpose -- so this reports and never refuses. What it makes visible is the
   SHAPE of the build: 122 surfaces with 300 overlapping pairs is a kitbash, 1 surface is a skin,
   and only one of those two can have a seamless silhouette. */
/* WHAT IS IN HERE, AND WHERE IT IS.
   An agent cannot use a mouse, so "select the wing and rotate it" has to be a list of names and a
   list of numbers. This is that list: every named node under the subject, with the transform it
   currently has and the size of the box it occupies. It is what `F.apply` moves. */
/* The camera, as a caller can use it: the spec string it was framed with, and that spec read
   back as numbers. `az` and `el` are what an orbit is added to; `view` is what goes into the next
   call. A preset like `3q` has no azimuth of its own, so it is resolved to one here rather than
   left for the caller to guess. */
F.at = function () {
  if (!S) return null;
  var name = S.view || '3q';
  var a = dirOf(name);
  var d = a.d;
  var len = Math.sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) || 1;
  var el = Math.asin(Math.max(-1, Math.min(1, d[1] / len))) * 180 / Math.PI;
  var az = Math.atan2(d[0], d[2]) * 180 / Math.PI;
  if (az < 0) az += 360;
  var b = bounds();
  return {
    view: name,
    az: Math.round(az * 10) / 10,
    el: Math.round(el * 10) / 10,
    zoom: a.zoom,
    margin: S.margin || 1.06,
    focus: S.focus || null,
    framed: S.framed || '',
    /* What a mirroring viewport needs to put its own camera in the same place. */
    target: b ? [r3(b.c[0]), r3(b.c[1]), r3(b.c[2])] : null,
    radius: b ? r3(b.radius) : 0
  };
};

F.nodes = function (limit) {
  var out = [];
  if (!S || S.flat) return out;
  var seen = {};
  var push = function (o, name, pos, rot, scl, box) {
    if (!name || seen[name]) { if (seen[name]) { seen[name].count++; return; } }
    var row = { name: name, count: 1, position: pos, rotation: rot, scale: scl, size: box };
    seen[name] = row;
    out.push(row);
  };
  try {
    if (S.kind === 'three') {
      S.root.traverse(function (o) {
        if (o === S.root) return;
        var nm = nameOf(o);
        if (!nm) return;
        var b = new S.T.Box3().setFromObject(o);
        var sz = b.isEmpty() ? [0, 0, 0]
               : [r3(b.max.x - b.min.x), r3(b.max.y - b.min.y), r3(b.max.z - b.min.z)];
        push(o, nm,
             [r3(o.position.x), r3(o.position.y), r3(o.position.z)],
             [r3(o.rotation.x * 180 / Math.PI), r3(o.rotation.y * 180 / Math.PI),
              r3(o.rotation.z * 180 / Math.PI)],
             [r3(o.scale.x), r3(o.scale.y), r3(o.scale.z)], sz);
      });
    } else {
      var walk = function (e) {
        if (e !== S.root && e.name) {
          var lp = e.getLocalPosition(), lr = e.getLocalEulerAngles(), ls = e.getLocalScale();
          push(e, e.name, [r3(lp.x), r3(lp.y), r3(lp.z)],
               [r3(lr.x), r3(lr.y), r3(lr.z)], [r3(ls.x), r3(ls.y), r3(ls.z)], [0, 0, 0]);
        }
        var k = e.children || [];
        for (var i = 0; i < k.length; i++) walk(k[i]);
      };
      walk(S.root);
    }
  } catch (e) { /* a listing must never cost the picture */ }
  return out.slice(0, limit || 60);
};

/* MOVE IT. This is the half of a modelling tool that a renderer alone is not.
   Each edit names a target and says what to do to it. Every field is optional, so an edit can be
   only a nudge:

     {"target":"wing", "rotate":[0,-20,0]}          turn it, degrees, relative
     {"target":"wing", "rotation":[0,-20,0]}        set the angle outright
     {"target":"head", "move":[0,0.1,0]}            nudge it, relative
     {"target":"head", "position":[0,1.8,0.2]}      put it there
     {"target":"tail", "scale":1.2}                 one number scales all three axes
     {"target":"backSpike", "visible":false}        hide it to see what it was covering
     {"target":"belly", "color":"#e8c39a"}          try a colour without a rebuild

   Nothing is rebuilt, so an edit is instant, and NOTHING IS SAVED EITHER: the answer echoes the
   transform each target ended up with, and the agent writes the numbers it liked into the builder
   that made the asset. A viewer that silently became the source of truth would be a worse tool
   than a viewer. */
/* WHO TO GRAB WHEN A NAME MATCHES.
   `pick` answers a different question — it finds GEOMETRY, because framing a camera on a group
   that holds no triangles frames nothing. Moving is the opposite: a wing is a group with fourteen
   meshes in it, and rotating each of the fourteen about its own origin is not the same operation
   as rotating the wing about the shoulder. The second one is what a person means.

   So: every node whose own name or material matches, minus any node that already has a matching
   ancestor. The topmost match wins and its children come with it, which is what selecting a
   parent does in Blender. */
var pickNodes = function (want) {
  var q = String(want || '').toLowerCase().trim();
  var hits = [];
  if (!S || !q) return hits;
  var match = function (o) {
    if (String(o.name || '').toLowerCase().indexOf(q) >= 0) return true;
    var mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (var i = 0; i < mats.length; i++) {
      if (mats[i] && String(mats[i].name || '').toLowerCase().indexOf(q) >= 0) return true;
    }
    return false;
  };
  var walk = function (o, under) {
    if (o !== S.root && match(o)) {
      if (!under) hits.push(o);
      under = true;
    }
    var kids = o.children || [];
    for (var i = 0; i < kids.length; i++) walk(kids[i], under);
  };
  walk(S.root, false);
  return hits;
};

F.apply = function (edits) {
  var done = [];
  if (!S || !edits || !edits.length) return done;
  var num3 = function (v, fallback) {
    if (typeof v === 'number') return [v, v, v];
    if (Array.isArray(v) && v.length === 3) return [Number(v[0]), Number(v[1]), Number(v[2])];
    return fallback;
  };
  for (var i = 0; i < edits.length; i++) {
    var ed = edits[i] || {};
    var hit = pickNodes(ed.target || ed.name || '');
    if (!hit || !hit.length) { done.push({ target: ed.target || '', found: 0 }); continue; }
    for (var j = 0; j < hit.length; j++) {
      var o = hit[j];
      try {
        var mv = num3(ed.move || ed.translate, null);
        var pos = num3(ed.position, null);
        var rot = num3(ed.rotation, null);
        var spin = num3(ed.rotate || ed.turn, null);
        var scl = num3(ed.scale, null);
        if (S.kind === 'three') {
          if (pos) o.position.set(pos[0], pos[1], pos[2]);
          if (mv) o.position.set(o.position.x + mv[0], o.position.y + mv[1], o.position.z + mv[2]);
          var D = Math.PI / 180;
          if (rot) o.rotation.set(rot[0] * D, rot[1] * D, rot[2] * D);
          if (spin) o.rotation.set(o.rotation.x + spin[0] * D, o.rotation.y + spin[1] * D,
                                   o.rotation.z + spin[2] * D);
          if (scl) o.scale.set(scl[0], scl[1], scl[2]);
          if (ed.visible === false || ed.visible === true) o.visible = ed.visible;
          if (ed.color && o.material) {
            var ms = Array.isArray(o.material) ? o.material : [o.material];
            for (var m = 0; m < ms.length; m++) {
              if (ms[m] && ms[m].color && ms[m].color.set) ms[m].color.set(ed.color);
            }
          }
          o.updateMatrixWorld(true);
        } else {
          if (pos) o.setLocalPosition(pos[0], pos[1], pos[2]);
          if (mv) { var lp = o.getLocalPosition();
                    o.setLocalPosition(lp.x + mv[0], lp.y + mv[1], lp.z + mv[2]); }
          if (rot) o.setLocalEulerAngles(rot[0], rot[1], rot[2]);
          if (spin) { var lr = o.getLocalEulerAngles();
                      o.setLocalEulerAngles(lr.x + spin[0], lr.y + spin[1], lr.z + spin[2]); }
          if (scl) o.setLocalScale(scl[0], scl[1], scl[2]);
          if (ed.visible === false || ed.visible === true) o.enabled = ed.visible;
        }
      } catch (err) { /* one bad edit must not lose the others */ }
    }
    var o0 = hit[0], row = { target: ed.target || ed.name || '', found: hit.length };
    try {
      if (S.kind === 'three') {
        row.position = [r3(o0.position.x), r3(o0.position.y), r3(o0.position.z)];
        row.rotation = [r3(o0.rotation.x * 180 / Math.PI), r3(o0.rotation.y * 180 / Math.PI),
                        r3(o0.rotation.z * 180 / Math.PI)];
        row.scale = [r3(o0.scale.x), r3(o0.scale.y), r3(o0.scale.z)];
      }
    } catch (err) { /* the echo is a courtesy, not the operation */ }
    done.push(row);
  }
  return done;
};

F.solidity = function () {
  var out = { surfaces: 0, overlapping_pairs: 0, largest_share: 0 };
  if (!S || S.flat) return out;
  var rows = meshBoxes();
  out.surfaces = rows.length;
  if (!rows.length) return out;
  var tot = 0, big = 0;
  for (var i = 0; i < rows.length; i++) { tot += rows[i].tris || 0; big = Math.max(big, rows[i].tris || 0); }
  out.largest_share = tot > 0 ? Math.round(big / tot * 100) : 0;
  /* Quadratic, and deliberately so: a few hundred meshes is 50k box tests, which is nothing
     beside one render, and any cheaper structure would be a lie about how exact this is. */
  var cap = Math.min(rows.length, 400), pairs = 0;
  for (var a = 0; a < cap; a++) {
    for (var b = a + 1; b < cap; b++) {
      var A = rows[a], B = rows[b], hit = true;
      for (var k = 0; k < 3; k++) {
        /* A shared face is not an overlap. Require real interpenetration, scaled to the smaller
           box, so two blocks stacked on each other do not read as one fused mass. */
        var slack = Math.min(A.hi[k] - A.lo[k], B.hi[k] - B.lo[k]) * 0.08;
        if (A.lo[k] + slack >= B.hi[k] || B.lo[k] + slack >= A.hi[k]) { hit = false; break; }
      }
      if (hit) pairs++;
    }
  }
  out.overlapping_pairs = pairs;
  out.measured_of = cap;
  return out;
};

F.stats = function () {
  var out = { engine: S ? S.kind : '', flat: !!(S && S.flat),
              framed: S ? (S.framed || 'unknown') : '' };
  if (!S) return out;
  try {
    var b = bounds();
    if (b) {
      out.bbox_size = [r3(b.size[0]), r3(b.size[1]), r3(b.size[2])];
      out.bbox_center = [r3(b.c[0]), r3(b.c[1]), r3(b.c[2])];
      out.radius = r3(b.radius);
    }
    if (S.flat) {
      out.image = [S.flat.width || 0, S.flat.height || 0];
      return out;
    }
    var tris = 0, meshes = 0, mats = [], objs = 0;
    if (S.kind === 'three') {
      S.root.traverse(function (o) {
        objs++;
        if (!o.isMesh && !o.isPoints && !o.isLine) return;
        meshes++;
        var g = o.geometry;
        if (g && g.index) tris += g.index.count / 3;
        else if (g && g.attributes && g.attributes.position) tris += g.attributes.position.count / 3;
        var ms = Array.isArray(o.material) ? o.material : [o.material];
        for (var i = 0; i < ms.length; i++) {
          if (ms[i] && mats.indexOf(ms[i]) < 0) mats.push(ms[i]);
        }
      });
      if (S.renderer && S.renderer.info) {
        out.draw_calls = S.renderer.info.render.calls;
        out.gpu_triangles = S.renderer.info.render.triangles;
        out.textures = S.renderer.info.memory.textures;
      }
    } else {
      var walk = function (e) {
        objs++;
        var mi = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
        for (var i = 0; i < mi.length; i++) {
          meshes++;
          var pr = mi[i].mesh && mi[i].mesh.primitive && mi[i].mesh.primitive[0];
          if (pr && pr.count) tris += pr.count / 3;
          if (mi[i].material && mats.indexOf(mi[i].material) < 0) mats.push(mi[i].material);
        }
        var kids = e.children || [];
        for (var j = 0; j < kids.length; j++) walk(kids[j]);
      };
      walk(S.root);
    }
    out.objects = objs - 1;
    out.meshes = meshes;
    out.triangles = Math.round(tris);
    out.materials = mats.length;
    out.material_names = mats.slice(0, 6).map(function (m) { return m.name || '(unnamed)'; });
  } catch (e) { out.error = String(e).slice(0, 200); }
  try {
    out.parts = F.parts();
    out.stance = F.stance();
    out.solidity = F.solidity();
  } catch (e) { /* measurement must never cost the picture */ }
  if (log.length) out.log = log.slice(0, 30);
  return out;
};

F.ready = function () { return { built: !!S, engine: S ? S.kind : '' }; };
})();
"""
