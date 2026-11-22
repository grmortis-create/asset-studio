/**
 * GARMENTS THAT HANG LIKE CLOTH.
 *
 * Two agents built the same lolita dress for the same body, one in Blender and one in the forge,
 * with the same method: rings of points by height, joined into a grid. The Blender skirt read as a
 * bell and the forge skirt as a ball. Measured, the difference was two numbers, not a tool:
 *
 *  - FLARE THAT KEEPS GOING. The forge profile reached 97 % of its width a third of the way down
 *    and then stood straight (slope 1.16 at the waist, 0.19 at the band): a dome. Blender's kept
 *    widening all the way to the ruffles (slope 0.34 at the band) and ended 3.8 cm wider.
 *  - AN ELLIPSE, NOT A CIRCLE. Cloth over hips is wider than it is deep. Blender's flare in front
 *    and behind was 0.86 of the flare at the sides; the forge skirt was round, and a round skirt
 *    seen from the side is a ball.
 *
 * `skirtArrays` builds the whole skirt with both rules as defaults: the upper skirt from the waist
 * to the band, gathers that open from small to big, and stacked ruffle tiers that each start tucked
 * under the one above and flare out past it, with a scalloped lace hem. Pure arrays, so a test can
 * measure the silhouette; `ops.skirt` turns them into geometry.
 *
 * Space: y up, the body faces +z, x is the body's left. Angles go round the y axis with
 * x = cos(th), z = sin(th): th = 0 is the left side, th = PI/2 the front.
 */

export type V2 = [number, number];

export interface SkirtTier {
  /** Height of the tier's top edge (tucked under the band or the tier above). */
  top: number;
  /** Height of its hem. */
  bottom: number;
  /** How far the hem flares out past the top, in metres. 0.046 */
  flare?: number;
  /** Gathers round the hem. 25 */
  waves?: number;
  /** Depth of those gathers at the hem, in metres. 0.022 */
  amp?: number;
  /** Turn the gathers so tiers do not line up. 0 */
  phase?: number;
}

export interface SkirtOptions {
  /** Height of the waistband. */
  waistY: number;
  /** Height where the upper skirt ends: the top of the first tier, or the hem with no tiers. */
  bandY: number;
  /** Radius at the waist: one number, [side, front], or a function of the angle (a body's hull). */
  waist: number | V2 | ((th: number) => number);
  /** Axis of the skirt at the waist, [x, z]. A skirt's centre sits behind the hips' front. [0, 0] */
  center?: V2;
  /** Axis at the band; the skirt leans between the two. Defaults to `center`. */
  bandCenter?: V2;
  /** Extra radius at the band, at the sides, in metres. 0.19 */
  flare?: number;
  /** Shape of the flare: 1 a straight cone, 1.7 a bell (the Blender dress), 3 or more a dome. 1.7 */
  bell?: number;
  /** Front/back share of the flare: an ellipse wider than it is deep. 0.86 */
  depth?: number;
  /** Gap over the waist, in metres. 0.012 */
  ease?: number;
  /** Folds: small ones at the waist opening into big ones lower down. */
  gathers?: { small?: number; smallCount?: number; big?: number; bigCount?: number };
  /** Ruffle tiers below the band, top first. None by default. */
  tiers?: SkirtTier[];
  /** Height of the scalloped lace on each tier's hem, in metres; 0 for none. 0.0095 */
  lace?: number;
  /** Scallops round each lace hem. 64 */
  scallops?: number;
  /** Points round the upper skirt / round a tier. 96 / 150 */
  segments?: number;
  tierSegments?: number;
  /** Rings from the waist to the band. 14 */
  rings?: number;
  /** The least radius allowed at an angle and height: keep the cloth off the body and the arms. */
  minR?: (th: number, y: number, center: V2) => number;
  /** The white lace band over the join of the upper skirt and the first tier; it also hides the
   *  step between them. `true` for the defaults, or { height 0.024, scallops 22 }. */
  band?: boolean | { height?: number; scallops?: number };
  /** Small bows round the band. `true` = 6, or { count 6, size 0.026, start (angle) }. */
  bows?: boolean | { count?: number; size?: number; start?: number };
  /** A big bow at the back of the waist with two tails lying on the skirt. `true`, or
   *  { size 0.12, tails (share of the way to the band) 0.8, width 0.045 }. */
  backBow?: boolean | { size?: number; tails?: number; width?: number };
}

export interface Part { pos: Float32Array; idx: Uint32Array }

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

function waistAt(o: SkirtOptions, th: number): number {
  const w = o.waist;
  if (typeof w === "function") return w(th);
  if (Array.isArray(w)) {
    const [a, b] = w;                                // radius of an ellipse at angle th
    return (a * b) / Math.sqrt((b * Math.cos(th)) ** 2 + (a * Math.sin(th)) ** 2);
  }
  return w;
}

/** Where the skirt's axis is at height y. */
export function skirtCenter(o: SkirtOptions, y: number): V2 {
  const a = o.center || [0, 0];
  const b = o.bandCenter || a;
  const t = sstep(o.waistY, o.bandY, y);
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** 0 at the waist, 1 at the band, along the profile `bell`. */
export function flareShare(o: SkirtOptions, y: number): number {
  const t = Math.min(1, Math.max(0, (o.waistY - y) / (o.waistY - o.bandY)));
  return 1 - Math.pow(1 - t, o.bell ?? 1.7);
}

/** Radius of the upper skirt's outer surface at angle th and height y, from its axis. */
export function skirtRadius(o: SkirtOptions, th: number, y: number, folds = true): number {
  const depth = o.depth ?? 0.86;
  const ell = 1 / Math.sqrt(Math.cos(th) ** 2 + (Math.sin(th) / depth) ** 2);   // 1 at the sides
  let r = waistAt(o, th) + (o.ease ?? 0.012) + (o.flare ?? 0.19) * flareShare(o, y) * ell;
  if (folds) {
    const g = o.gathers || {};
    const span = o.waistY - o.bandY;
    const small = (g.small ?? 0.006) * (1 - sstep(o.waistY - 0.02 * span / 0.27, o.waistY - 0.14 * span / 0.27, y));
    const big = (g.big ?? 0.010) * sstep(o.waistY - 0.04 * span / 0.27, o.waistY - 0.2 * span / 0.27, y);
    r += small * Math.sin((g.smallCount ?? 24) * th) + big * Math.sin((g.bigCount ?? 12) * th + 0.4);
  }
  if (o.minR) r = Math.max(r, o.minR(th, y, skirtCenter(o, y)));
  return r;
}

/** Rings of points (each closed round) into one indexed grid, normals facing out. */
function gridOf(rows: number[][][]): Part {
  const n = rows[0].length;
  const pos = new Float32Array(rows.length * n * 3);
  let k = 0;
  for (const row of rows) for (const p of row) { pos[k++] = p[0]; pos[k++] = p[1]; pos[k++] = p[2]; }
  const idx: number[] = [];
  for (let r = 0; r + 1 < rows.length; r++) {
    for (let i = 0; i < n; i++) {
      const a = r * n + i, b = r * n + (i + 1) % n, c = (r + 1) * n + i, d = (r + 1) * n + (i + 1) % n;
      // th runs from the left side to the front and rows go DOWN: (along x down) points out.
      idx.push(a, b, c, b, d, c);
    }
  }
  return { pos, idx: new Uint32Array(idx) };
}

const at = (c: V2, th: number, r: number, y: number): number[] => [c[0] + Math.cos(th) * r, y, c[1] + Math.sin(th) * r];

export interface SkirtArrays { body: Part; tiers: Part[]; lace: Part[]; band: Part | null; bows: Part | null; backBow: Part | null }

export function skirtArrays(o: SkirtOptions): SkirtArrays {
  if (!(o.waistY > o.bandY)) throw new Error("skirt: waistY must be above bandY");
  const N = o.segments ?? 96;
  const R = o.rings ?? 14;
  const rows: number[][][] = [];
  for (let k = 0; k <= R; k++) {
    // denser near the waist, where the gathers turn fastest
    const t = Math.pow(k / R, 1.25);
    const y = o.waistY + (o.bandY - o.waistY) * t;
    const c = skirtCenter(o, y);
    const row: number[][] = [];
    for (let i = 0; i < N; i++) {
      const th = (2 * Math.PI * i) / N;
      row.push(at(c, th, skirtRadius(o, th, y), y));
    }
    rows.push(row);
  }
  const body = gridOf(rows);

  const tiers: Part[] = [];
  const lace: Part[] = [];
  const NT = o.tierSegments ?? 150;
  const laceH = o.lace ?? 0.0095;
  const sc = o.scallops ?? 64;
  (o.tiers || []).forEach((T, ti) => {
    const c = skirtCenter(o, o.bandY);
    const flare = T.flare ?? 0.046, waves = T.waves ?? 25, amp = T.amp ?? 0.022, ph = T.phase ?? 0;
    const trows: number[][][] = [];
    const nrow = 5;
    for (let k = 0; k <= nrow; k++) {
      const v = k / nrow;
      const y = T.top + (T.bottom - T.top) * v;
      const row: number[][] = [];
      for (let i = 0; i < NT; i++) {
        const th = (2 * Math.PI * i) / NT;
        // a gathered ruffle: hangs from the band, bellies out, flares at the hem; each tier
        // starts 1 cm further out than the one above, so its top hides under that tier's hem
        let r = skirtRadius(o, th, o.bandY, false) + 0.002 + ti * 0.010;
        r += flare * Math.pow(v, 1.4) + 0.006 * Math.sin(Math.PI * v);
        r += (0.002 + amp * Math.pow(v, 1.5)) * Math.sin(waves * th + ph);
        if (o.minR) r = Math.max(r, o.minR(th, y, c) + 0.012);
        row.push(at(c, th, r, y));
      }
      trows.push(row);
    }
    tiers.push(gridOf(trows));
    if (laceH > 0) {
      // the white scalloped edge: from the hem, a little out and down, scallops along the bottom
      const hem = trows[trows.length - 1];
      const out: number[][][] = [[], []];
      for (let i = 0; i < NT; i++) {
        const th = (2 * Math.PI * i) / NT;
        const p = hem[i];
        const dx = p[0] - c[0], dz = p[2] - c[1];
        const L = Math.hypot(dx, dz) || 1;
        const lift = 0.0015;
        out[0].push([p[0] + (dx / L) * lift, p[1], p[2] + (dz / L) * lift]);
        const drop = laceH * (0.55 + 0.45 * Math.abs(Math.cos((sc * th) / 2)));
        const push = 0.004;
        out[1].push([p[0] + (dx / L) * (lift + push), p[1] - drop, p[2] + (dz / L) * (lift + push)]);
      }
      lace.push(gridOf(out));
    }
  });
  // ---- the details: lace band, small bows, the back bow
  const bandOpt = o.band === true ? {} : o.band || null;
  const band = bandOpt ? bandArrays(o, bandOpt.height ?? 0.024, bandOpt.scallops ?? 22) : null;
  const bowOpt = o.bows === true ? {} : o.bows || null;
  let bows: Part | null = null;
  if (bowOpt) {
    const n = bowOpt.count ?? 6, s = bowOpt.size ?? 0.026, start = bowOpt.start ?? Math.PI / 2 + Math.PI / n;
    const parts: Part[] = [];
    for (let i = 0; i < n; i++) {
      const th = start + (2 * Math.PI * i) / n;
      const y = o.bandY + 0.002;
      const c = skirtCenter(o, y);
      const r = skirtRadius(o, th, y, false) + (bandOpt ? 0.0095 : 0) + 0.004;
      parts.push(bowArrays(at(c, th, r, y), th, s, 0.15));
    }
    bows = joinParts(parts);
  }
  const backOpt = o.backBow === true ? {} : o.backBow || null;
  const backBow = backOpt ? backBowArrays(o, backOpt.size ?? 0.12, backOpt.tails ?? 0.8, backOpt.width ?? 0.045) : null;
  return { body, tiers, lace, band, bows, backBow };
}

/** The silhouette numbers that told the two skirts apart, for a check or a test. */
export function skirtShape(o: SkirtOptions): { bandWidth: number; bandDepth: number; slopeTop: number; slopeBand: number; dome: boolean } {
  const y0 = o.waistY, y1 = o.bandY, span = y0 - y1;
  const side = (y: number) => skirtRadius(o, 0, y, false);
  const front = (y: number) => skirtRadius(o, Math.PI / 2, y, false);
  const slope = (ya: number, yb: number) => (side(yb) - side(ya)) / (ya - yb);
  // the first 5-20 % below the waist, and the stretch 70-95 % of the way to the band
  const slopeTop = slope(y0 - 0.05 * span, y0 - 0.2 * span);
  const slopeBand = slope(y0 - 0.7 * span, y0 - 0.95 * span);
  return {
    bandWidth: 2 * side(y1), bandDepth: 2 * front(y1), slopeTop, slopeBand,
    // Measured on the two dresses: Blender's bell 0.30, the forge's dome 0.18.
    dome: slopeBand < 0.22 * slopeTop,
  };
}

// ------------------------------------------------------------------------------------- details

function joinParts(parts: Part[]): Part {
  const nv = parts.reduce((a, p) => a + p.pos.length, 0);
  const ni = parts.reduce((a, p) => a + p.idx.length, 0);
  const pos = new Float32Array(nv), idx = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const p of parts) {
    pos.set(p.pos, vo);
    for (let i = 0; i < p.idx.length; i++) idx[io + i] = p.idx[i] + vo / 3;
    vo += p.pos.length; io += p.idx.length;
  }
  return { pos, idx };
}

/** The lace band: a ring standing just off the skirt round the band, scalloped top and bottom. */
function bandArrays(o: SkirtOptions, h: number, sc: number): Part {
  const N = o.segments ?? 96;
  const rows: number[][][] = [[], [], []];
  for (let i = 0; i < N; i++) {
    const th = (2 * Math.PI * i) / N;
    const pic = 0.0025 * Math.abs(Math.cos((sc * th) / 2));   // little picot points on both edges
    const ys = [o.bandY + h / 2 + pic, o.bandY, o.bandY - h / 2 - pic];
    ys.forEach((y, k) => {
      const c = skirtCenter(o, Math.max(y, o.bandY));
      // stands on the first tier's top, which is 2 mm out; the band sits 7.5 mm further
      rows[k].push(at(c, th, skirtRadius(o, th, Math.max(y, o.bandY), false) + 0.0095, y));
    });
  }
  return gridOf(rows);
}

/** An ellipsoid as a grid in a local frame (t along the band, u up, n out), placed at `p`. */
function ellipsoid(p: number[], tAx: number[], uAx: number[], nAx: number[],
                   c: number[], rad: number[], roll: number, nu = 14, nv = 9): Part {
  const pos: number[] = [];
  const cr = Math.cos(roll), sr = Math.sin(roll);
  for (let j = 0; j <= nv; j++) {
    const v = (j / nv) * Math.PI;
    for (let i = 0; i < nu; i++) {
      const u = (i / nu) * 2 * Math.PI;
      let x = rad[0] * Math.sin(v) * Math.cos(u), y = rad[1] * Math.cos(v), z = rad[2] * Math.sin(v) * Math.sin(u);
      [x, y] = [x * cr - y * sr, x * sr + y * cr];
      x += c[0]; y += c[1]; z += c[2];
      pos.push(p[0] + tAx[0] * x + uAx[0] * y + nAx[0] * z, p[1] + tAx[1] * x + uAx[1] * y + nAx[1] * z,
               p[2] + tAx[2] * x + uAx[2] * y + nAx[2] * z);
    }
  }
  const idx: number[] = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = j * nu + i, b = j * nu + (i + 1) % nu, cc = (j + 1) * nu + i, d = (j + 1) * nu + (i + 1) % nu;
    idx.push(a, cc, b, b, cc, d);
  }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
}

/** A flat ribbon from `from` along `dir` in the plane of t and u, `w` wide, with a forked end. */
function tailArrays(p: number[], tAx: number[], uAx: number[], nAx: number[], from: number[], ang: number, len: number, w: number): Part {
  const pos: number[] = [];
  const n = 6;
  const d = [Math.sin(ang), -Math.cos(ang)];          // in (t, u): down and out to one side
  const side = [Math.cos(ang), Math.sin(ang)];
  for (let k = 0; k <= n; k++) {
    const s = k / n;
    for (const e of [-1, 1]) {
      // the swallowtail cut: at the end, the outer edge runs a little further than the inner one
      const extra = k === n && e > 0 ? 0.3 * w : 0;
      const x = from[0] + d[0] * (len * s + extra) + side[0] * e * w / 2;
      const y = from[1] + d[1] * (len * s + extra) + side[1] * e * w / 2;
      const z = from[2] + 0.004 * Math.sin(Math.PI * s);
      pos.push(p[0] + tAx[0] * x + uAx[0] * y + nAx[0] * z, p[1] + tAx[1] * x + uAx[1] * y + nAx[1] * z,
               p[2] + tAx[2] * x + uAx[2] * y + nAx[2] * z);
    }
  }
  const idx: number[] = [];
  for (let k = 0; k < n; k++) { const a = 2 * k; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
}

/** A small bow: two loops, a knot and two tails, facing out of the surface at angle th. */
function bowArrays(p: number[], th: number, s: number, lift: number): Part {
  const nAx = [Math.cos(th), lift, Math.sin(th)];
  const L = Math.hypot(nAx[0], nAx[1], nAx[2]); nAx[0] /= L; nAx[1] /= L; nAx[2] /= L;
  const uAx = [0, 1, 0];
  const tAx = [Math.sin(th), 0, -Math.cos(th)];         // along the band: u x n
  return joinParts([
    ellipsoid(p, tAx, uAx, nAx, [-0.5 * s, 0.06 * s, 0.1 * s], [0.5 * s, 0.3 * s, 0.13 * s], 0.28),
    ellipsoid(p, tAx, uAx, nAx, [0.5 * s, 0.06 * s, 0.1 * s], [0.5 * s, 0.3 * s, 0.13 * s], -0.28),
    ellipsoid(p, tAx, uAx, nAx, [0, 0, 0.17 * s], [0.16 * s, 0.21 * s, 0.14 * s], 0, 10, 7),
    tailArrays(p, tAx, uAx, nAx, [-0.05 * s, -0.1 * s, 0.12 * s], -0.38, 1.05 * s, 0.22 * s),
    tailArrays(p, tAx, uAx, nAx, [0.05 * s, -0.1 * s, 0.12 * s], 0.38, 1.05 * s, 0.22 * s),
  ]);
}

/** The big bow at the back of the waist, and its two tails lying on the skirt down toward the band. */
function backBowArrays(o: SkirtOptions, s: number, share: number, w: number): Part {
  const th = -Math.PI / 2;                              // the back (-z)
  const y = o.waistY + 0.012;
  const c = skirtCenter(o, o.waistY);
  const p = at(c, th, skirtRadius(o, th, o.waistY, false) + 0.012, y);
  const bow = bowArrays(p, th, s, 0.35);
  const tails: Part[] = [];
  for (const side of [-1, 1]) {
    const rows: number[][][] = [[], []];
    const n = 18;
    for (let k = 0; k <= n; k++) {
      const f = k / n;
      const yy = o.waistY - 0.005 - f * share * (o.waistY - o.bandY);
      const tc = th + side * (0.05 + 0.3 * f);
      const cc = skirtCenter(o, yy);
      const r = skirtRadius(o, tc, yy, false) + 0.011 + 0.006 * Math.sin(Math.PI * f);
      const half = (w + 0.012 * f) / 2 / Math.max(r, 0.05);   // width as an angle on the surface
      rows[0].push(at(cc, tc - half, r, yy));
      rows[1].push(at(cc, tc + half, r, yy - (k === n ? 0.012 : 0)));   // a slanted end, cut like ribbon
    }
    // two rows along the tail: make a strip of (n+1) x 2
    const pos: number[] = [];
    for (let k = 0; k <= n; k++) { pos.push(...rows[0][k], ...rows[1][k]); }
    const idx: number[] = [];
    for (let k = 0; k < n; k++) { const a = 2 * k; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
    tails.push({ pos: new Float32Array(pos), idx: new Uint32Array(idx) });
  }
  return joinParts([bow, ...tails]);
}
