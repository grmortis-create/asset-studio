// The operations library: what an agent writing procedural code has instead of Blender's
// modifier stack.
//
// This is the gap that mattered. An agent can already build shapes out of primitives — what it
// could not do was the twenty operations that turn a pile of primitives into a model: weld the
// seams, smooth by angle, subdivide, mirror, array, deform, displace, scatter, solidify, cut a
// hole. Blender has all of them and calls them modifiers. Godot has CSG. Unity has ProBuilder.
// Three.js has none of them, which is why hand-written procedural assets look hand-written.
//
// Two rules shaped the file:
//
//   1. THE ALGORITHMS TAKE PLAIN ARRAYS. Every core routine works on Float32Array positions and
//      a Uint32Array index, with a thin three.js wrapper beside it. That is testable in node with
//      no browser and no engine, which for geometry code — where an off-by-one in a winding order
//      is invisible until it is rendered — is the difference between tested and hoped-for.
//   2. AGENTS CANNOT LOOK. `check()` returns a defect report as numbers: degenerate triangles,
//      unwelded seams, inverted winding, missing normals and UVs. Blender makes a human look at
//      a screen; this hands the same judgement to something that cannot see one.

export type V3 = [number, number, number];
export interface Mesh { pos: Float32Array; idx: Uint32Array; normal?: Float32Array; uv?: Float32Array }

const EPS = 1e-9;

// ------------------------------------------------------------------ small maths
/** Deterministic noise needs a deterministic source. Mulberry32: tiny, fast, well distributed. */
export function rng(seed = 1): () => number {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const hash3 = (x: number, y: number, z: number, seed: number) => {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 2147483647) ^ seed;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Value noise in three dimensions, in 0..1. Enough for scales, bark, rock and dents. */
export function noise3(x: number, y: number, z: number, seed = 1): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = fade(x - xi), yf = fade(y - yi), zf = fade(z - zi);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const c = (dx: number, dy: number, dz: number) => hash3(xi + dx, yi + dy, zi + dz, seed);
  const x00 = lerp(c(0, 0, 0), c(1, 0, 0), xf);
  const x10 = lerp(c(0, 1, 0), c(1, 1, 0), xf);
  const x01 = lerp(c(0, 0, 1), c(1, 0, 1), xf);
  const x11 = lerp(c(0, 1, 1), c(1, 1, 1), xf);
  return lerp(lerp(x00, x10, yf), lerp(x01, x11, yf), zf);
}

/** Several octaves of it, which is what makes a surface look like a material rather than a pattern. */
export function fbm(x: number, y: number, z: number, octaves = 4, gain = 0.5, lacunarity = 2, seed = 1): number {
  let amp = 1, freq = 1, sum = 0, norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * noise3(x * freq, y * freq, z * freq, seed + i * 977);
    norm += amp;
    amp *= gain;
    freq *= lacunarity;
  }
  return norm > 0 ? sum / norm : 0;
}

// ------------------------------------------------------------------ indexing
/** Give a non-indexed soup an index, so the topology operations have something to work with. */
export function indexOf(pos: Float32Array, idx?: Uint32Array | null): Uint32Array {
  if (idx && idx.length) return idx;
  const n = pos.length / 3;
  const out = new Uint32Array(n);
  for (let i = 0; i < n; i++) out[i] = i;
  return out;
}

/**
 * Merge vertices that sit within `tol` of each other — Blender's Merge by Distance.
 *
 * THE operation. A creature built from separate primitives has a crack at every join, and no
 * amount of material work hides a seam that is really there: the light finds it, the silhouette
 * finds it, and smooth shading cannot cross it because the two sides do not share a vertex.
 *
 * The cell size is the tolerance, and the 27 neighbouring cells are searched, so a pair that
 * straddles a cell boundary still finds each other. A plain hash of the rounded coordinate —
 * which is the obvious implementation — misses exactly those pairs and welds about half of them.
 */
export function weldArrays(pos: Float32Array, idx: Uint32Array, tol = 1e-4):
  { pos: Float32Array; idx: Uint32Array; map: Uint32Array; merged: number } {
  const n = pos.length / 3;
  const cell = Math.max(tol, 1e-7);
  const buckets = new Map<string, number[]>();
  const map = new Uint32Array(n);
  const keep: number[] = [];
  const tol2 = tol * tol;

  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell), cz = Math.floor(z / cell);
    let found = -1;
    for (let dx = -1; dx <= 1 && found < 0; dx++) {
      for (let dy = -1; dy <= 1 && found < 0; dy++) {
        for (let dz = -1; dz <= 1 && found < 0; dz++) {
          const b = buckets.get((cx + dx) + "," + (cy + dy) + "," + (cz + dz));
          if (!b) continue;
          for (const j of b) {
            const ox = pos[j * 3] - x, oy = pos[j * 3 + 1] - y, oz = pos[j * 3 + 2] - z;
            if (ox * ox + oy * oy + oz * oz <= tol2) { found = j; break; }
          }
        }
      }
    }
    if (found >= 0) { map[i] = map[found]; continue; }
    const key = cx + "," + cy + "," + cz;
    let b = buckets.get(key);
    if (!b) { b = []; buckets.set(key, b); }
    b.push(i);
    map[i] = keep.length;
    keep.push(i);
  }

  const outPos = new Float32Array(keep.length * 3);
  for (let k = 0; k < keep.length; k++) {
    const s = keep[k] * 3;
    outPos[k * 3] = pos[s];
    outPos[k * 3 + 1] = pos[s + 1];
    outPos[k * 3 + 2] = pos[s + 2];
  }
  // A triangle whose corners collapsed onto each other is no longer a triangle. Dropping it here
  // is what stops a welded mesh reporting thousands of zero-area faces afterwards.
  const outIdx: number[] = [];
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = map[idx[t]], b = map[idx[t + 1]], c = map[idx[t + 2]];
    if (a === b || b === c || a === c) continue;
    outIdx.push(a, b, c);
  }
  return { pos: outPos, idx: Uint32Array.from(outIdx), map, merged: n - keep.length };
}

// ------------------------------------------------------------------ normals
export function faceNormal(pos: Float32Array, a: number, b: number, c: number): V3 {
  const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
  const e1x = pos[b * 3] - ax, e1y = pos[b * 3 + 1] - ay, e1z = pos[b * 3 + 2] - az;
  const e2x = pos[c * 3] - ax, e2y = pos[c * 3 + 1] - ay, e2z = pos[c * 3 + 2] - az;
  const nx = e1y * e2z - e1z * e2y;
  const ny = e1z * e2x - e1x * e2z;
  const nz = e1x * e2y - e1y * e2x;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

/**
 * Blender's Shade Auto Smooth: average the neighbours of a face only where the crease between
 * them is gentler than `angle`. A hard edge stays hard and a curve goes smooth, in one pass.
 *
 * Averaging everything is what "computeVertexNormals" does, and it rounds off the corners of a
 * box; averaging nothing is flat shading, and it facets a sphere. Neither is what anybody wants,
 * which is why every serious tool has this operation and three.js does not.
 */
export function smoothNormalsArrays(pos: Float32Array, idx: Uint32Array, angleDeg = 40): Float32Array {
  const tris = idx.length / 3;
  const fn = new Float32Array(tris * 3);
  for (let t = 0; t < tris; t++) {
    const n = faceNormal(pos, idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
    fn[t * 3] = n[0]; fn[t * 3 + 1] = n[1]; fn[t * 3 + 2] = n[2];
  }
  // Faces touching each vertex.
  const at: number[][] = [];
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k];
      (at[v] || (at[v] = [])).push(t);
    }
  }
  const cosLimit = Math.cos((angleDeg * Math.PI) / 180);
  const out = new Float32Array(pos.length);
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k];
      let nx = 0, ny = 0, nz = 0;
      for (const o of at[v] || []) {
        const d = fn[t * 3] * fn[o * 3] + fn[t * 3 + 1] * fn[o * 3 + 1] + fn[t * 3 + 2] * fn[o * 3 + 2];
        if (d < cosLimit) continue;
        nx += fn[o * 3]; ny += fn[o * 3 + 1]; nz += fn[o * 3 + 2];
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      // An indexed mesh has ONE normal per vertex, so a vertex on a crease gets the average of
      // whichever face asked last. Splitting it would change the index buffer; that is what
      // `smooth()` does on the three side, by writing per-corner normals instead.
      out[v * 3] = nx / l; out[v * 3 + 1] = ny / l; out[v * 3 + 2] = nz / l;
    }
  }
  return out;
}

/** Per-corner normals, which is what a crease actually needs: the same position, two normals. */
export function smoothCornerNormals(pos: Float32Array, idx: Uint32Array, angleDeg = 40):
  { pos: Float32Array; normal: Float32Array } {
  const tris = idx.length / 3;
  const fn = new Float32Array(tris * 3);
  for (let t = 0; t < tris; t++) {
    const n = faceNormal(pos, idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]);
    fn[t * 3] = n[0]; fn[t * 3 + 1] = n[1]; fn[t * 3 + 2] = n[2];
  }
  const at: number[][] = [];
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) { const v = idx[t * 3 + k]; (at[v] || (at[v] = [])).push(t); }
  }
  const cosLimit = Math.cos((angleDeg * Math.PI) / 180);
  const outPos = new Float32Array(tris * 9);
  const outNor = new Float32Array(tris * 9);
  for (let t = 0; t < tris; t++) {
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k];
      let nx = 0, ny = 0, nz = 0;
      for (const o of at[v] || []) {
        const d = fn[t * 3] * fn[o * 3] + fn[t * 3 + 1] * fn[o * 3 + 1] + fn[t * 3 + 2] * fn[o * 3 + 2];
        if (d < cosLimit) continue;
        nx += fn[o * 3]; ny += fn[o * 3 + 1]; nz += fn[o * 3 + 2];
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      const w = (t * 3 + k) * 3;
      outPos[w] = pos[v * 3]; outPos[w + 1] = pos[v * 3 + 1]; outPos[w + 2] = pos[v * 3 + 2];
      outNor[w] = nx / l; outNor[w + 1] = ny / l; outNor[w + 2] = nz / l;
    }
  }
  return { pos: outPos, normal: outNor };
}

// ------------------------------------------------------------------ subdivision
const edgeKey = (a: number, b: number) => (a < b ? a + "_" + b : b + "_" + a);

/**
 * Loop subdivision — the triangle cousin of Blender's Subdivision Surface modifier.
 *
 * Each triangle becomes four, new vertices land on the 3/8-1/8 stencil, and the old ones move
 * by the valence rule. A boundary edge keeps its own 1/2-1/2 rule so an open surface does not
 * shrink away from its own border, which is the failure that makes naive subdivision unusable
 * on anything that is not a closed solid.
 */
export function subdivideArrays(pos: Float32Array, idx: Uint32Array, levels = 1):
  { pos: Float32Array; idx: Uint32Array } {
  let P = pos, I = idx;
  for (let l = 0; l < Math.max(0, Math.min(4, levels)); l++) ({ pos: P, idx: I } = subdivideOnce(P, I));
  return { pos: P, idx: I };
}

function subdivideOnce(pos: Float32Array, idx: Uint32Array): { pos: Float32Array; idx: Uint32Array } {
  const nv = pos.length / 3;
  const tris = idx.length / 3;
  const faces: Record<string, number[]> = {};
  const opposite: Record<string, number[]> = {};
  const neighbours: Set<number>[] = [];
  for (let i = 0; i < nv; i++) neighbours.push(new Set());

  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const pairs: Array<[number, number, number]> = [[a, b, c], [b, c, a], [c, a, b]];
    for (const [u, v, w] of pairs) {
      const k = edgeKey(u, v);
      (faces[k] || (faces[k] = [])).push(t);
      (opposite[k] || (opposite[k] = [])).push(w);
      neighbours[u].add(v);
      neighbours[v].add(u);
    }
  }

  const outPos: number[] = [];
  for (let i = 0; i < nv; i++) outPos.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);

  // New vertex on each edge.
  const edgeVert = new Map<string, number>();
  for (const k of Object.keys(faces)) {
    const [us, vs] = k.split("_");
    const u = +us, v = +vs;
    const opp = opposite[k];
    let x: number, y: number, z: number;
    if (opp.length >= 2) {
      x = (3 / 8) * (pos[u * 3] + pos[v * 3]) + (1 / 8) * (pos[opp[0] * 3] + pos[opp[1] * 3]);
      y = (3 / 8) * (pos[u * 3 + 1] + pos[v * 3 + 1]) + (1 / 8) * (pos[opp[0] * 3 + 1] + pos[opp[1] * 3 + 1]);
      z = (3 / 8) * (pos[u * 3 + 2] + pos[v * 3 + 2]) + (1 / 8) * (pos[opp[0] * 3 + 2] + pos[opp[1] * 3 + 2]);
    } else {
      x = 0.5 * (pos[u * 3] + pos[v * 3]);
      y = 0.5 * (pos[u * 3 + 1] + pos[v * 3 + 1]);
      z = 0.5 * (pos[u * 3 + 2] + pos[v * 3 + 2]);
    }
    edgeVert.set(k, outPos.length / 3);
    outPos.push(x, y, z);
  }

  // Old vertices move.
  const boundary = new Set<number>();
  for (const k of Object.keys(faces)) {
    if (faces[k].length >= 2) continue;
    const [us, vs] = k.split("_");
    boundary.add(+us);
    boundary.add(+vs);
  }
  for (let i = 0; i < nv; i++) {
    const nb = [...neighbours[i]];
    if (!nb.length) continue;
    if (boundary.has(i)) {
      // On a border, only the two border neighbours count, or the edge creeps inwards.
      const ends = nb.filter((j) => (faces[edgeKey(i, j)] || []).length < 2);
      if (ends.length !== 2) continue;
      for (let c = 0; c < 3; c++) {
        outPos[i * 3 + c] = 0.75 * pos[i * 3 + c] + 0.125 * (pos[ends[0] * 3 + c] + pos[ends[1] * 3 + c]);
      }
      continue;
    }
    const n = nb.length;
    const beta = n === 3 ? 3 / 16 : 3 / (8 * n);
    for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (const j of nb) sum += pos[j * 3 + c];
      outPos[i * 3 + c] = pos[i * 3 + c] * (1 - n * beta) + beta * sum;
    }
  }

  const outIdx: number[] = [];
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const ab = edgeVert.get(edgeKey(a, b))!;
    const bc = edgeVert.get(edgeKey(b, c))!;
    const ca = edgeVert.get(edgeKey(c, a))!;
    outIdx.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
  }
  return { pos: Float32Array.from(outPos), idx: Uint32Array.from(outIdx) };
}

// ------------------------------------------------------------------ transforms
/**
 * Mirror across a plane and weld the seam — Blender's Mirror modifier.
 *
 * Reflecting reverses the handedness of every triangle, so the winding has to be flipped too or
 * the whole mirrored half renders inside out. That failure is invisible in a lit render, which
 * is exactly why the face-orientation overlay exists.
 */
export function mirrorArrays(pos: Float32Array, idx: Uint32Array, axis: 0 | 1 | 2 = 0, weldSeam = true, tol = 1e-4):
  { pos: Float32Array; idx: Uint32Array } {
  const n = pos.length / 3;
  const outPos = new Float32Array(pos.length * 2);
  outPos.set(pos, 0);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) outPos[(n + i) * 3 + c] = c === axis ? -pos[i * 3 + c] : pos[i * 3 + c];
  }
  const outIdx = new Uint32Array(idx.length * 2);
  outIdx.set(idx, 0);
  for (let t = 0; t + 2 < idx.length; t += 3) {
    outIdx[idx.length + t] = idx[t] + n;
    outIdx[idx.length + t + 1] = idx[t + 2] + n;   // reversed: a reflection flips the winding
    outIdx[idx.length + t + 2] = idx[t + 1] + n;
  }
  if (!weldSeam) return { pos: outPos, idx: outIdx };
  const w = weldArrays(outPos, outIdx, tol);
  return { pos: w.pos, idx: w.idx };
}

/** Copies along an offset — Blender's Array modifier. */
export function arrayArrays(pos: Float32Array, idx: Uint32Array, count: number, offset: V3, weldJoins = false, tol = 1e-4):
  { pos: Float32Array; idx: Uint32Array } {
  const c = Math.max(1, Math.floor(count));
  const n = pos.length / 3;
  const outPos = new Float32Array(pos.length * c);
  const outIdx = new Uint32Array(idx.length * c);
  for (let k = 0; k < c; k++) {
    for (let i = 0; i < n; i++) {
      outPos[(k * n + i) * 3] = pos[i * 3] + offset[0] * k;
      outPos[(k * n + i) * 3 + 1] = pos[i * 3 + 1] + offset[1] * k;
      outPos[(k * n + i) * 3 + 2] = pos[i * 3 + 2] + offset[2] * k;
    }
    for (let t = 0; t < idx.length; t++) outIdx[k * idx.length + t] = idx[t] + k * n;
  }
  if (!weldJoins) return { pos: outPos, idx: outIdx };
  const w = weldArrays(outPos, outIdx, tol);
  return { pos: w.pos, idx: w.idx };
}

export type DeformKind = "taper" | "twist" | "bend" | "stretch";

/**
 * Blender's Simple Deform, along one axis, over the bounding range of the mesh.
 *
 * `amount` is read as: taper — the scale at the far end (0.5 halves it); twist — radians over the
 * whole length; bend — radians over the whole length; stretch — the scale at the far end.
 */
export function deformArrays(pos: Float32Array, kind: DeformKind, amount: number, axis: 0 | 1 | 2 = 1): Float32Array {
  const out = new Float32Array(pos);
  const n = pos.length / 3;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const v = pos[i * 3 + axis];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const span = hi - lo;
  if (!(span > EPS)) return out;
  const others: [number, number] = axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1];
  for (let i = 0; i < n; i++) {
    const t = (pos[i * 3 + axis] - lo) / span;
    const a = others[0], b = others[1];
    if (kind === "taper" || kind === "stretch") {
      const s = 1 + (amount - 1) * t;
      out[i * 3 + a] = pos[i * 3 + a] * s;
      out[i * 3 + b] = pos[i * 3 + b] * s;
      if (kind === "stretch") out[i * 3 + axis] = lo + (pos[i * 3 + axis] - lo) * (2 - s);
    } else if (kind === "twist") {
      const ang = amount * t;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const x = pos[i * 3 + a], y = pos[i * 3 + b];
      out[i * 3 + a] = x * ca - y * sa;
      out[i * 3 + b] = x * sa + y * ca;
    } else {
      // Bend wraps the axis onto an arc of `amount` radians, keeping arc length.
      const ang = amount * t;
      const r = span / (Math.abs(amount) > EPS ? amount : EPS);
      const off = pos[i * 3 + a];
      out[i * 3 + axis] = lo + (r - off) * Math.sin(ang);
      out[i * 3 + a] = r - (r - off) * Math.cos(ang);
    }
  }
  return out;
}

/** Push every vertex along its normal by a noise field — scales, bark, rock, dents. */
export function displaceArrays(pos: Float32Array, normal: Float32Array, amp: number, freq = 3, octaves = 3, seed = 1): Float32Array {
  const out = new Float32Array(pos);
  const n = pos.length / 3;
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const d = (fbm(x * freq, y * freq, z * freq, octaves, 0.5, 2, seed) - 0.5) * 2 * amp;
    out[i * 3] = x + (normal[i * 3] || 0) * d;
    out[i * 3 + 1] = y + (normal[i * 3 + 1] || 0) * d;
    out[i * 3 + 2] = z + (normal[i * 3 + 2] || 0) * d;
  }
  return out;
}

/** Thicken an open surface — Blender's Solidify. The rim closes the two shells into a solid. */
export function solidifyArrays(pos: Float32Array, idx: Uint32Array, normal: Float32Array, thickness: number):
  { pos: Float32Array; idx: Uint32Array } {
  const n = pos.length / 3;
  const outPos = new Float32Array(pos.length * 2);
  outPos.set(pos, 0);
  for (let i = 0; i < n; i++) {
    outPos[(n + i) * 3] = pos[i * 3] - (normal[i * 3] || 0) * thickness;
    outPos[(n + i) * 3 + 1] = pos[i * 3 + 1] - (normal[i * 3 + 1] || 0) * thickness;
    outPos[(n + i) * 3 + 2] = pos[i * 3 + 2] - (normal[i * 3 + 2] || 0) * thickness;
  }
  const out: number[] = [];
  for (let t = 0; t + 2 < idx.length; t += 3) {
    out.push(idx[t], idx[t + 1], idx[t + 2]);
    out.push(idx[t] + n, idx[t + 2] + n, idx[t + 1] + n);     // inner shell faces the other way
  }
  // A border edge belongs to one face only; those are the ones that need a wall.
  const seen = new Map<string, number>();
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const tri = [idx[t], idx[t + 1], idx[t + 2]];
    for (let k = 0; k < 3; k++) {
      const key = edgeKey(tri[k], tri[(k + 1) % 3]);
      seen.set(key, (seen.get(key) || 0) + 1);
    }
  }
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const tri = [idx[t], idx[t + 1], idx[t + 2]];
    for (let k = 0; k < 3; k++) {
      const a = tri[k], b = tri[(k + 1) % 3];
      if ((seen.get(edgeKey(a, b)) || 0) !== 1) continue;
      out.push(a, b, b + n, a, b + n, a + n);
    }
  }
  return { pos: outPos, idx: Uint32Array.from(out) };
}

// ------------------------------------------------------------------ sampling
/**
 * Points spread over a surface, area-weighted — Blender's scatter, and how scales, spikes,
 * feathers, rivets and foliage get placed without a hand-written loop per feature.
 */
export function scatterArrays(pos: Float32Array, idx: Uint32Array, count: number, seed = 1):
  Array<{ p: V3; n: V3 }> {
  const tris = idx.length / 3;
  if (!tris || count <= 0) return [];
  const areas = new Float64Array(tris);
  let total = 0;
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    const e1x = pos[b * 3] - pos[a * 3], e1y = pos[b * 3 + 1] - pos[a * 3 + 1], e1z = pos[b * 3 + 2] - pos[a * 3 + 2];
    const e2x = pos[c * 3] - pos[a * 3], e2y = pos[c * 3 + 1] - pos[a * 3 + 1], e2z = pos[c * 3 + 2] - pos[a * 3 + 2];
    const cx = e1y * e2z - e1z * e2y, cy = e1z * e2x - e1x * e2z, cz = e1x * e2y - e1y * e2x;
    // Area-weighted, not per-triangle. Uniform per triangle clumps every point onto the dense
    // parts of the mesh, which on a creature means all the scales end up on its face.
    total += (areas[t] = Math.hypot(cx, cy, cz) / 2);
  }
  if (!(total > 0)) return [];
  const cum = new Float64Array(tris);
  let run = 0;
  for (let t = 0; t < tris; t++) { run += areas[t]; cum[t] = run / total; }

  const rand = rng(seed);
  const out: Array<{ p: V3; n: V3 }> = [];
  for (let i = 0; i < count; i++) {
    const r = rand();
    let lo = 0, hi = tris - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < r) lo = mid + 1; else hi = mid; }
    const t = lo;
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    let u = rand(), v = rand();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const w = 1 - u - v;
    out.push({
      p: [
        pos[a * 3] * w + pos[b * 3] * u + pos[c * 3] * v,
        pos[a * 3 + 1] * w + pos[b * 3 + 1] * u + pos[c * 3 + 1] * v,
        pos[a * 3 + 2] * w + pos[b * 3 + 2] * u + pos[c * 3 + 2] * v,
      ],
      n: faceNormal(pos, a, b, c),
    });
  }
  return out;
}

// ------------------------------------------------------------------ uvs
export type UvMode = "box" | "cylinder" | "sphere";

/** UVs, so a texture can be put on it at all. Box projection is the safe default; a cylinder is
 *  right for a limb or a trunk, a sphere for a head. */
export function uvArrays(pos: Float32Array, idx: Uint32Array, mode: UvMode = "box", scale = 1): Float32Array {
  const n = pos.length / 3;
  const uv = new Float32Array(n * 2);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, pos[i * 3]); maxX = Math.max(maxX, pos[i * 3]);
    minY = Math.min(minY, pos[i * 3 + 1]); maxY = Math.max(maxY, pos[i * 3 + 1]);
    minZ = Math.min(minZ, pos[i * 3 + 2]); maxZ = Math.max(maxZ, pos[i * 3 + 2]);
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  const sx = Math.max(EPS, maxX - minX), sy = Math.max(EPS, maxY - minY), sz = Math.max(EPS, maxZ - minZ);
  const nrm = normalsFor(pos, idx);

  for (let i = 0; i < n; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    if (mode === "cylinder") {
      uv[i * 2] = ((Math.atan2(z - cz, x - cx) / (Math.PI * 2)) + 0.5) * scale;
      uv[i * 2 + 1] = ((y - minY) / sy) * scale;
    } else if (mode === "sphere") {
      const dx = x - cx, dy = y - cy, dz = z - cz;
      const r = Math.hypot(dx, dy, dz) || 1;
      uv[i * 2] = ((Math.atan2(dz, dx) / (Math.PI * 2)) + 0.5) * scale;
      uv[i * 2 + 1] = (Math.acos(Math.min(1, Math.max(-1, dy / r))) / Math.PI) * scale;
    } else {
      // Box: project onto whichever plane the surface faces most, so a face never smears.
      const ax = Math.abs(nrm[i * 3]), ay = Math.abs(nrm[i * 3 + 1]), az = Math.abs(nrm[i * 3 + 2]);
      if (ax >= ay && ax >= az) { uv[i * 2] = ((z - minZ) / sz) * scale; uv[i * 2 + 1] = ((y - minY) / sy) * scale; }
      else if (ay >= az) { uv[i * 2] = ((x - minX) / sx) * scale; uv[i * 2 + 1] = ((z - minZ) / sz) * scale; }
      else { uv[i * 2] = ((x - minX) / sx) * scale; uv[i * 2 + 1] = ((y - minY) / sy) * scale; }
    }
  }
  return uv;
}

function normalsFor(pos: Float32Array, idx: Uint32Array): Float32Array {
  const out = new Float32Array(pos.length);
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2];
    const n = faceNormal(pos, a, b, c);
    for (const v of [a, b, c]) {
      out[v * 3] += n[0]; out[v * 3 + 1] += n[1]; out[v * 3 + 2] += n[2];
    }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l; out[i + 1] /= l; out[i + 2] /= l;
  }
  return out;
}
export { normalsFor as vertexNormals };

// ------------------------------------------------------------------ simplify
/**
 * Grid-cluster decimation: collapse everything inside a cell to one vertex.
 *
 * It is NOT quadric error simplification, and it does not pretend to be — it does not preserve
 * silhouettes as carefully and it will round a sharp corner. What it does do is run in one pass
 * on any mesh however broken, which is what a level-of-detail chain for a background prop needs.
 */
export function simplifyArrays(pos: Float32Array, idx: Uint32Array, cell: number):
  { pos: Float32Array; idx: Uint32Array; ratio: number } {
  if (!(cell > 0)) return { pos, idx, ratio: 1 };
  const n = pos.length / 3;
  const snapped = new Float32Array(pos.length);
  for (let i = 0; i < n * 3; i++) snapped[i] = Math.round(pos[i] / cell) * cell;
  const w = weldArrays(snapped, idx, cell * 0.25);
  return { pos: w.pos, idx: w.idx, ratio: idx.length ? w.idx.length / idx.length : 1 };
}

// ------------------------------------------------------------------ the report
export interface Defects {
  vertices: number;
  triangles: number;
  degenerate: number;
  /** Vertices that sit on top of another but are not the same vertex: an unwelded seam. */
  duplicates: number;
  /** Edges used by only one triangle, AS AUTHORED. High on a mesh made of loose parts. */
  boundaryEdges: number;
  /** Open edges that survive a weld. THIS is a hole; `boundaryEdges` may just be loose pieces. */
  holes: number;
  /** Edges used by three or more: the mesh folds back on itself there. */
  nonManifoldEdges: number;
  /** Signed volume of the welded form. Negative means the whole thing is inside out. */
  volume: number;
  inverted: boolean;
  hasNormals: boolean;
  hasUVs: boolean;
  bounds: { min: V3; max: V3; size: V3 };
  /** Plain sentences, in the order they are worth acting on. */
  notes: string[];
}

/**
 * The defect report.
 *
 * This is the operation that has no equivalent in Blender, Godot or Unity, and it exists because
 * the user of this library cannot see. Every one of these numbers stands for a fault that is
 * invisible in a lit render and obvious in a wireframe — and an agent only ever gets the render.
 */
export function checkArrays(pos: Float32Array, idx: Uint32Array, normal?: Float32Array | null, uv?: Float32Array | null): Defects {
  const n = pos.length / 3;
  const tris = idx.length / 3;

  // Everything topological is measured TWICE: once as authored, and once on the welded form.
  //
  // Measuring only one of them gives a confidently wrong answer in a very common case. A mesh
  // with per-corner normals — which is what smooth shading by angle produces — has no shared
  // vertices at all, so as authored every edge is a border and every vertex a duplicate. Judged
  // that way a perfectly good model reads as ten thousand holes. And a mesh made of loose
  // primitives, judged only after welding, reads as flawless while the light finds every crack.
  const raw = topology(pos, idx);
  const w = weldArrays(pos, idx, 1e-5);
  const welded = topology(w.pos, w.idx);

  const degenerate = raw.degenerate;
  const volume = welded.volume;
  const boundaryEdges = raw.boundary;
  const holes = welded.boundary;
  const nonManifoldEdges = welded.nonManifold;
  const duplicates = w.merged;

  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, pos[i * 3]); maxX = Math.max(maxX, pos[i * 3]);
    minY = Math.min(minY, pos[i * 3 + 1]); maxY = Math.max(maxY, pos[i * 3 + 1]);
    minZ = Math.min(minZ, pos[i * 3 + 2]); maxZ = Math.max(maxZ, pos[i * 3 + 2]);
  }
  if (!n) { minX = minY = minZ = maxX = maxY = maxZ = 0; }

  const notes: string[] = [];
  const solid = holes === 0;
  if (solid && volume < 0) notes.push("INSIDE OUT — every face points inwards. Reverse the winding, or the model renders as a hole in the world.");
  if (degenerate) notes.push(degenerate + " degenerate triangle" + (degenerate === 1 ? "" : "s") + " with no area. They shade as black specks. Weld, which drops them.");
  if (holes > 0) {
    notes.push(holes + " open edge" + (holes === 1 ? "" : "s") + " survive a weld — that is a real hole in the surface. "
      + "Fine on a flat piece; on a closed shape it is missing geometry.");
  } else if (boundaryEdges > 0) {
    notes.push(boundaryEdges + " open edge" + (boundaryEdges === 1 ? "" : "s") + ", but the seams are not welded — "
      + "welding closes every one of them, drops " + duplicates + " duplicate vertices, and lets smooth shading cross the joins.");
  }
  if (nonManifoldEdges) notes.push(nonManifoldEdges + " edge" + (nonManifoldEdges === 1 ? "" : "s") + " used by three or more faces. Booleans and subdivision misbehave there.");
  if (!normal || !normal.length) notes.push("No normals. It will shade flat, faceted and dull.");
  if (!uv || !uv.length) notes.push("No UVs. No image texture can be put on it.");
  if (!notes.length) notes.push("Nothing wrong found: closed, welded, wound the right way, with normals and UVs.");

  return {
    vertices: n, triangles: tris, degenerate, duplicates, boundaryEdges, holes, nonManifoldEdges,
    volume: Math.round(volume * 1e6) / 1e6,
    inverted: solid && volume < 0,
    hasNormals: !!(normal && normal.length),
    hasUVs: !!(uv && uv.length),
    bounds: {
      min: [minX, minY, minZ], max: [maxX, maxY, maxZ],
      size: [maxX - minX, maxY - minY, maxZ - minZ],
    },
    notes,
  };
}

/** Edge use, degenerate faces and signed volume for one index buffer. */
function topology(pos: Float32Array, idx: Uint32Array):
  { degenerate: number; volume: number; boundary: number; nonManifold: number } {
  const tris = idx.length / 3;
  let degenerate = 0;
  let volume = 0;
  const edges = new Map<string, number>();
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    if (a === b || b === c || a === c) { degenerate++; continue; }
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2];
    const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    if (Math.hypot(nx, ny, nz) < 1e-12) degenerate++;
    // Six times the signed volume of the tetrahedron to the origin; summed, it is the volume.
    volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    for (const [u, v] of [[a, b], [b, c], [c, a]] as Array<[number, number]>) {
      const k = edgeKey(u, v);
      edges.set(k, (edges.get(k) || 0) + 1);
    }
  }
  let boundary = 0, nonManifold = 0;
  for (const c of edges.values()) {
    if (c === 1) boundary++;
    else if (c > 2) nonManifold++;
  }
  return { degenerate, volume, boundary, nonManifold };
}

/** Reverse every triangle. The fix for a mesh the report calls inside out. */
export function flipArrays(idx: Uint32Array): Uint32Array {
  const out = new Uint32Array(idx.length);
  for (let t = 0; t + 2 < idx.length; t += 3) {
    out[t] = idx[t];
    out[t + 1] = idx[t + 2];
    out[t + 2] = idx[t + 1];
  }
  return out;
}

// ==================================================================== three.js
//
// Everything above is arrays. Everything below is the same operations wearing a BufferGeometry,
// which is what asset code actually holds. `T` is passed in rather than imported for the reason
// the whole editor passes it in: two copies of three in one page is a very long afternoon.

export interface Ops {
  merge(object: any): any;
  weld(geo: any, tol?: number): any;
  smooth(geo: any, angleDeg?: number): any;
  subdivide(geo: any, levels?: number): any;
  mirror(geo: any, axis?: 0 | 1 | 2, weldSeam?: boolean): any;
  array(geo: any, count: number, offset: V3, weldJoins?: boolean): any;
  deform(geo: any, kind: DeformKind, amount: number, axis?: 0 | 1 | 2): any;
  displace(geo: any, amp: number, freq?: number, octaves?: number, seed?: number): any;
  solidify(geo: any, thickness: number): any;
  scatter(geo: any, count: number, seed?: number): Array<{ p: V3; n: V3 }>;
  uv(geo: any, mode?: UvMode, scale?: number): any;
  simplify(geo: any, cell: number): any;
  flip(geo: any): any;
  check(target: any): Defects;
  /** The whole pipeline in one call: flatten, weld, smooth. What turns a pile into a model. */
  skin(object: any, opts?: { tol?: number; angle?: number; subdivide?: number }): any;
  /** The convex wrapping of an object, a geometry or a flat list of points. Godot's collision shape. */
  hull(target: any): any;
  /** Union, subtract or intersect two closed objects or geometries, in world space. */
  boolean(a: any, b: any, op?: BooleanOp): any;
  /** A skin over a field: below zero is inside. Surface nets, the table-free marching cubes. */
  isosurface(field: (x: number, y: number, z: number) => number, min: V3, max: V3, res?: V3 | number, iso?: number): any;
  /** Spheres blended into one organic body, smoothed and ready. The fast way to a creature's mass. */
  blobs(balls: Blob[], opts?: { res?: number; margin?: number; angle?: number }): any;
  /** FABRIK on a chain of joints; see rig.ts for the version that poses bones. */
  ik: typeof fabrik;
  // ---- the modelling tools (model.ts) ----
  /** Catmull-Clark on the recovered quads. `creaseAngle` keeps edges sharper than that; `sharpness` says for how many levels. */
  subsurf(geo: any, levels?: number, opts?: { creaseAngle?: number; sharpness?: number }): any;
  /** Round every edge sharper than `angle` degrees with `segments` steps of `width`. */
  bevel(geo: any, opts?: { width?: number; segments?: number; angle?: number }): any;
  /** Smart projection unwrap: islands by facing, packed with a margin. Sets `uv` and `uv1`. */
  unwrap(geo: any, opts?: { angle?: number; seamAngle?: number; margin?: number }): any;
  /** One even closed surface from anything closed, at `res` voxels across. */
  remesh(geo: any, opts?: { res?: number }): any;
  /** Taubin smoothing: jaggedness out, volume kept, boundary fixed. */
  relax(geo: any, opts?: { iterations?: number; lambda?: number; mu?: number }): any;
  /** Bone-heat skin weights, as skinIndex/skinWeight arrays for `maxBones` per vertex. */
  heatWeights(geo: any, bones: Array<{ head: V3; tail: V3 }>, opts?: { maxBones?: number; visibility?: boolean }): { index: Uint16Array; weight: Float32Array };
  /** Ambient occlusion into the geometry's own UVs. Unwrap first. */
  bakeAO(geo: any, size?: number, opts?: { rays?: number; distance?: number }): Baked;
  /** Curvature (convex bright, concave dark) into the geometry's UVs: the mask for wear and dirt. */
  bakeCurvature(geo: any, size?: number, opts?: { scale?: number }): Baked;
  /** A tangent-space normal map: `high`'s detail onto `low`'s UVs. */
  bakeNormalMap(low: any, high: any, size?: number, opts?: { distance?: number }): Baked;
  /** A baked map as a texture of this engine, ready to put on a material. */
  texture(baked: Baked, opts?: { srgb?: boolean }): any;
  noise: typeof noise3;
  fbm: typeof fbm;
  rng: typeof rng;
}

function read(geo: any): { pos: Float32Array; idx: Uint32Array } {
  const p = geo?.attributes?.position;
  if (!p) return { pos: new Float32Array(0), idx: new Uint32Array(0) };
  const pos = p.array instanceof Float32Array ? p.array : Float32Array.from(p.array);
  const idx = geo.index ? Uint32Array.from(geo.index.array) : indexOf(pos, null);
  return { pos, idx };
}

function write(T: any, pos: Float32Array, idx: Uint32Array | null, normal?: Float32Array, uv?: Float32Array): any {
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(pos, 3));
  if (idx) g.setIndex(new T.Uint32BufferAttribute(idx, 1));
  if (normal) g.setAttribute("normal", new T.Float32BufferAttribute(normal, 3));
  if (uv) g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
  if (!normal) g.computeVertexNormals();
  return g;
}

export function makeOps(T: any): Ops {
  /**
   * Flatten a whole object tree into ONE geometry in world space.
   *
   * This is the operation the rest depend on. An asset built as thirty primitives cannot be
   * welded, smoothed or subdivided while it is still thirty objects — the seams are between
   * meshes, and no per-mesh operation can reach across. Merging first is what makes a procedural
   * creature into a single surface, which is the difference the Blender comparison came down to.
   */
  function merge(object: any): any {
    const parts: Array<{ pos: Float32Array; idx: Uint32Array }> = [];
    object.updateMatrixWorld?.(true);
    const inv = object.isObject3D && object.matrixWorld
      ? new T.Matrix4().copy(object.matrixWorld).invert() : new T.Matrix4();
    const v = new T.Vector3();
    const walk = (o: any) => {
      if (o.isMesh && o.geometry?.attributes?.position && o.visible !== false) {
        const { pos, idx } = read(o.geometry);
        const m = new T.Matrix4().multiplyMatrices(inv, o.matrixWorld);
        const out = new Float32Array(pos.length);
        for (let i = 0; i < pos.length; i += 3) {
          v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(m);
          out[i] = v.x; out[i + 1] = v.y; out[i + 2] = v.z;
        }
        parts.push({ pos: out, idx });
      }
      for (const c of o.children || []) walk(c);
    };
    walk(object);
    let nPos = 0, nIdx = 0;
    for (const p of parts) { nPos += p.pos.length; nIdx += p.idx.length; }
    const pos = new Float32Array(nPos);
    const idx = new Uint32Array(nIdx);
    let po = 0, io = 0, base = 0;
    for (const p of parts) {
      pos.set(p.pos, po);
      for (let i = 0; i < p.idx.length; i++) idx[io + i] = p.idx[i] + base;
      base += p.pos.length / 3;
      po += p.pos.length;
      io += p.idx.length;
    }
    return write(T, pos, idx);
  }

  const ops: Ops = {
    merge,
    weld(geo, tol = 1e-4) {
      const { pos, idx } = read(geo);
      const w = weldArrays(pos, idx, tol);
      return write(T, w.pos, w.idx);
    },
    smooth(geo, angleDeg = 40) {
      const { pos, idx } = read(geo);
      const s = smoothCornerNormals(pos, idx, angleDeg);
      // Corner normals mean no index: the same position carries two normals across a crease,
      // which is the whole point and cannot be expressed in an indexed buffer.
      return write(T, s.pos, null, s.normal);
    },
    subdivide(geo, levels = 1) {
      const { pos, idx } = read(geo);
      const s = subdivideArrays(pos, idx, levels);
      return write(T, s.pos, s.idx);
    },
    mirror(geo, axis = 0, weldSeam = true) {
      const { pos, idx } = read(geo);
      const m = mirrorArrays(pos, idx, axis, weldSeam);
      return write(T, m.pos, m.idx);
    },
    array(geo, count, offset, weldJoins = false) {
      const { pos, idx } = read(geo);
      const a = arrayArrays(pos, idx, count, offset, weldJoins);
      return write(T, a.pos, a.idx);
    },
    deform(geo, kind, amount, axis = 1) {
      const { pos, idx } = read(geo);
      return write(T, deformArrays(pos, kind, amount, axis), idx);
    },
    displace(geo, amp, freq = 3, octaves = 3, seed = 1) {
      const { pos, idx } = read(geo);
      const n = normalsFor(pos, idx);
      return write(T, displaceArrays(pos, n, amp, freq, octaves, seed), idx);
    },
    solidify(geo, thickness) {
      const { pos, idx } = read(geo);
      const n = normalsFor(pos, idx);
      const s = solidifyArrays(pos, idx, n, thickness);
      return write(T, s.pos, s.idx);
    },
    scatter(geo, count, seed = 1) {
      const { pos, idx } = read(geo);
      return scatterArrays(pos, idx, count, seed);
    },
    uv(geo, mode = "box", scale = 1) {
      const { pos, idx } = read(geo);
      const g = write(T, pos, idx);
      g.setAttribute("uv", new T.Float32BufferAttribute(uvArrays(pos, idx, mode, scale), 2));
      return g;
    },
    simplify(geo, cell) {
      const { pos, idx } = read(geo);
      const s = simplifyArrays(pos, idx, cell);
      return write(T, s.pos, s.idx);
    },
    flip(geo) {
      const { pos, idx } = read(geo);
      return write(T, pos, flipArrays(idx));
    },
    check(target) {
      const geo = target?.isObject3D ? merge(target) : target;
      const { pos, idx } = read(geo);
      return checkArrays(pos, idx, geo?.attributes?.normal?.array, geo?.attributes?.uv?.array);
    },
    skin(object, opts = {}) {
      const { tol = 1e-3, angle = 40, subdivide: levels = 0 } = opts;
      let geo = object?.isObject3D ? merge(object) : object;
      let { pos, idx } = read(geo);
      const w = weldArrays(pos, idx, tol);
      pos = w.pos; idx = w.idx;
      if (levels > 0) ({ pos, idx } = subdivideArrays(pos, idx, levels));
      const s = smoothCornerNormals(pos, idx, angle);
      geo = write(T, s.pos, null, s.normal);
      geo.userData = { welded: w.merged, triangles: idx.length / 3 };
      return geo;
    },
    hull(target) {
      let pts: Float32Array;
      if (target instanceof Float32Array) pts = target;
      else if (Array.isArray(target)) pts = Float32Array.from(target.flat(2) as number[]);
      else pts = read(target?.isObject3D ? merge(target) : target).pos;
      const h = hullArrays(pts);
      if (!h) throw new Error("hull: the points are flat or a line, nothing to wrap");
      const s = smoothCornerNormals(h.pos, h.idx, 0);   // flat faces: a hull is all creases
      const g = write(T, s.pos, null, s.normal);
      g.userData = { triangles: h.idx.length / 3 };
      return g;
    },
    boolean(a, b, op = "union") {
      const A = read(a?.isObject3D ? merge(a) : a), B = read(b?.isObject3D ? merge(b) : b);
      const r = csgArrays(A, B, op);
      const s = smoothCornerNormals(r.pos, r.idx, 40);
      const g = write(T, s.pos, null, s.normal);
      g.userData = { triangles: r.idx.length / 3, op };
      return g;
    },
    isosurface(field, min, max, res = 32, iso = 0) {
      const r = isosurfaceArrays(field, min, max, res, iso);
      const s = smoothCornerNormals(r.pos, r.idx, 80);
      return write(T, s.pos, null, s.normal);
    },
    blobs(balls, opts = {}) {
      const { res = 48, margin = 1.5, angle = 80 } = opts;
      const box = blobBounds(balls, margin, res);
      const r = isosurfaceArrays(blobField(balls), box.min, box.max, box.res, 0);
      const s = smoothCornerNormals(r.pos, r.idx, angle);
      const g = write(T, s.pos, null, s.normal);
      g.userData = { triangles: r.idx.length / 3, balls: balls.length };
      return g;
    },
    ik: fabrik,
    subsurf(geo, levels = 1, opts = {}) {
      const { pos, idx } = read(geo);
      const r = subdivideCC(pos, idx, levels, opts);
      const s = smoothCornerNormals(r.pos, r.idx, opts.creaseAngle ? Math.min(89, opts.creaseAngle) : 60);
      return write(T, s.pos, null, s.normal);
    },
    bevel(geo, opts = {}) {
      const { pos, idx } = read(geo);
      const r = bevelArrays(pos, idx, opts);
      const s = smoothCornerNormals(r.pos, r.idx, 40);
      return write(T, s.pos, null, s.normal);
    },
    unwrap(geo, opts = {}) {
      const { pos, idx } = read(geo);
      const r = unwrapArrays(pos, idx, opts);
      const g = write(T, r.pos, r.idx, normalsFor(r.pos, r.idx), r.uv);
      // Both names, because three reads lightmaps and ambient occlusion from the second set.
      g.setAttribute("uv1", g.attributes.uv.clone());
      g.userData = { ...(g.userData || {}), islands: r.islands };
      return g;
    },
    remesh(geo, opts = {}) {
      const { pos, idx } = read(geo);
      const r = remeshArrays(pos, idx, opts);
      const s = smoothCornerNormals(r.pos, r.idx, 80);
      return write(T, s.pos, null, s.normal);
    },
    relax(geo, opts = {}) {
      const { pos, idx } = read(geo);
      const p = relaxArrays(pos, idx, opts);
      const g = write(T, p, idx, normalsFor(p, idx));
      if (geo?.attributes?.uv) g.setAttribute("uv", geo.attributes.uv.clone());
      return g;
    },
    heatWeights(geo, bones, opts = {}) {
      const { pos, idx } = read(geo);
      return heatWeightsArrays(pos, idx, bones, opts);
    },
    bakeAO(geo, size = 256, opts = {}) {
      const { pos, idx } = read(geo);
      const uv = geo?.attributes?.uv?.array;
      if (!uv) throw new Error("bakeAO: the geometry has no uv — unwrap it first");
      return bakeAO(pos, idx, uv instanceof Float32Array ? uv : Float32Array.from(uv), size, opts);
    },
    bakeCurvature(geo, size = 256, opts = {}) {
      const { pos, idx } = read(geo);
      const uv = geo?.attributes?.uv?.array;
      if (!uv) throw new Error("bakeCurvature: the geometry has no uv — unwrap it first");
      return bakeCurvature(pos, idx, uv instanceof Float32Array ? uv : Float32Array.from(uv), size, opts);
    },
    bakeNormalMap(low, high, size = 512, opts = {}) {
      const L = read(low), H = read(high?.isObject3D ? merge(high) : high);
      const uv = low?.attributes?.uv?.array;
      if (!uv) throw new Error("bakeNormalMap: the low-poly has no uv — unwrap it first");
      return bakeNormalMap({ pos: L.pos, idx: L.idx, uv: uv instanceof Float32Array ? uv : Float32Array.from(uv) }, H, size, opts);
    },
    texture(baked, opts = {}) {
      const tex = new T.DataTexture(baked.data, baked.width, baked.height, T.RGBAFormat);
      if (opts.srgb && T.SRGBColorSpace) tex.colorSpace = T.SRGBColorSpace;
      tex.flipY = false;
      tex.needsUpdate = true;
      return tex;
    },
    noise: noise3,
    fbm,
    rng,
  };
  return ops;
}

// ------------------------------------------------------------------ convex hull
//
// Quickhull, in three dimensions. What Godot makes a collision shape from, and the fastest way
// to get a tight, closed, convex proxy for anything: hand it every vertex of a model and it
// returns the wrapping. Outward winding is guaranteed by construction — every face is oriented
// away from the centroid of the first tetrahedron, which stays strictly inside the hull.

interface HullFace { a: number; b: number; c: number; n: V3; d: number; out: number[]; alive: boolean }

export function hullArrays(points: Float32Array | number[]): { pos: Float32Array; idx: Uint32Array } | null {
  const P = points instanceof Float32Array ? points : Float32Array.from(points);
  const n = Math.floor(P.length / 3);
  if (n < 4) return null;
  const px = (i: number): V3 => [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
  const lo: V3 = [Infinity, Infinity, Infinity], hi: V3 = [-Infinity, -Infinity, -Infinity];
  const ext = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      const v = P[i * 3 + k];
      if (v < lo[k]) { lo[k] = v; ext[k * 2] = i; }
      if (v > hi[k]) { hi[k] = v; ext[k * 2 + 1] = i; }
    }
  }
  const scale = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const eps = scale * 1e-7;
  const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);

  // The first tetrahedron: the two farthest extremes, the point farthest from their line, the
  // point farthest from that plane. Any of them degenerate means the cloud is flat or a line.
  let p0 = 0, p1 = 0, best = -1;
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) {
    const d = len(sub(px(ext[i]), px(ext[j])));
    if (d > best) { best = d; p0 = ext[i]; p1 = ext[j]; }
  }
  if (best < eps) return null;
  const A = px(p0), B = px(p1), AB = sub(B, A);
  let p2 = -1; best = -1;
  for (let i = 0; i < n; i++) {
    const d = len(cross(AB, sub(px(i), A))) / len(AB);
    if (d > best) { best = d; p2 = i; }
  }
  if (p2 < 0 || best < eps) return null;
  const C = px(p2);
  const N0 = cross(AB, sub(C, A));
  const N0l = len(N0);
  let p3 = -1; best = -1;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(dot(N0, sub(px(i), A))) / N0l;
    if (d > best) { best = d; p3 = i; }
  }
  if (p3 < 0 || best < eps) return null;
  const D = px(p3);
  const centroid: V3 = [(A[0] + B[0] + C[0] + D[0]) / 4, (A[1] + B[1] + C[1] + D[1]) / 4, (A[2] + B[2] + C[2] + D[2]) / 4];

  const faces: HullFace[] = [];
  const makeFace = (a: number, b: number, c: number): HullFace | null => {
    const pa = px(a);
    let nn = cross(sub(px(b), pa), sub(px(c), pa));
    const l = len(nn);
    if (l < 1e-20) return null;
    nn = [nn[0] / l, nn[1] / l, nn[2] / l];
    let d = dot(nn, pa);
    if (dot(nn, centroid) - d > 0) { [b, c] = [c, b]; nn = [-nn[0], -nn[1], -nn[2]]; d = -d; }
    const f: HullFace = { a, b, c, n: nn, d, out: [], alive: true };
    faces.push(f);
    return f;
  };
  const dist = (f: HullFace, i: number) => dot(f.n, px(i)) - f.d;
  const assign = (candidates: number[], targets: HullFace[]) => {
    for (const i of candidates) {
      let bestF: HullFace | null = null, bestD = eps;
      for (const f of targets) { const d = dist(f, i); if (d > bestD) { bestD = d; bestF = f; } }
      if (bestF) bestF.out.push(i);
    }
  };
  const first = [makeFace(p0, p1, p2), makeFace(p0, p1, p3), makeFace(p0, p2, p3), makeFace(p1, p2, p3)].filter(Boolean) as HullFace[];
  const rest: number[] = [];
  for (let i = 0; i < n; i++) if (i !== p0 && i !== p1 && i !== p2 && i !== p3) rest.push(i);
  assign(rest, first);

  // Grow: take a face with points outside it, its farthest point becomes a vertex, every face it
  // can see goes, and the ring of edges left behind (the horizon) is stitched to the new vertex.
  let cursor = 0;
  let guard = 0;
  while (cursor < faces.length && guard++ < 200000) {
    const f = faces[cursor];
    if (!f.alive || !f.out.length) { cursor++; continue; }
    let eye = f.out[0], bestD = -1;
    for (const i of f.out) { const d = dist(f, i); if (d > bestD) { bestD = d; eye = i; } }
    const visible: HullFace[] = [];
    for (const g of faces) if (g.alive && dist(g, eye) > eps) visible.push(g);
    const edges = new Set<string>();
    for (const g of visible) { edges.add(g.a + "," + g.b); edges.add(g.b + "," + g.c); edges.add(g.c + "," + g.a); }
    const horizon: Array<[number, number]> = [];
    for (const g of visible) {
      for (const [a, b] of [[g.a, g.b], [g.b, g.c], [g.c, g.a]] as Array<[number, number]>) {
        if (!edges.has(b + "," + a)) horizon.push([a, b]);
      }
    }
    const orphans: number[] = [];
    for (const g of visible) { g.alive = false; for (const i of g.out) if (i !== eye) orphans.push(i); g.out = []; }
    const fresh: HullFace[] = [];
    for (const [a, b] of horizon) { const nf = makeFace(a, b, eye); if (nf) fresh.push(nf); }
    assign(orphans, fresh);
  }

  const remap = new Map<number, number>();
  const pos: number[] = [];
  const idx: number[] = [];
  const at = (i: number) => {
    let r = remap.get(i);
    if (r === undefined) { r = pos.length / 3; remap.set(i, r); pos.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]); }
    return r;
  };
  for (const f of faces) if (f.alive) idx.push(at(f.a), at(f.b), at(f.c));
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

// ------------------------------------------------------------------ boolean
//
// Constructive solid geometry on a BSP tree — Evan Wallace's csg.js, on plain arrays. Union,
// subtraction and intersection of two closed meshes, which is how a window gets cut into a wall
// and a handle grows out of a mug. Godot ships this as CSG nodes; here it is a call.
//
// Honest limits, the same as every BSP boolean: both inputs must be closed and outward; the
// output is correct but not pretty (long thin triangles at the cuts — run `weld` and `smooth`
// after), and two meshes of thousands of faces take a second or two. Coplanar faces are handled.

interface CVert { p: V3; n: V3 }
interface CPoly { v: CVert[]; n: V3; w: number }
interface BSP { n: V3 | null; w: number; front: BSP | null; back: BSP | null; polys: CPoly[] }

const CSG_EPS = 1e-5;

function cPlane(a: V3, b: V3, c: V3): { n: V3; w: number } | null {
  const ab: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n: V3 = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
  const l = Math.hypot(n[0], n[1], n[2]);
  if (l < 1e-20) return null;
  n[0] /= l; n[1] /= l; n[2] /= l;
  return { n, w: n[0] * a[0] + n[1] * a[1] + n[2] * a[2] };
}

function cSplit(pn: V3, pw: number, poly: CPoly, eps: number, coFront: CPoly[], coBack: CPoly[], front: CPoly[], back: CPoly[]) {
  const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;
  let type = 0;
  const types: number[] = [];
  for (const v of poly.v) {
    const t = pn[0] * v.p[0] + pn[1] * v.p[1] + pn[2] * v.p[2] - pw;
    const ty = t < -eps ? BACK : t > eps ? FRONT : COPLANAR;
    type |= ty;
    types.push(ty);
  }
  switch (type) {
    case COPLANAR: (pn[0] * poly.n[0] + pn[1] * poly.n[1] + pn[2] * poly.n[2] > 0 ? coFront : coBack).push(poly); break;
    case FRONT: front.push(poly); break;
    case BACK: back.push(poly); break;
    case SPANNING: {
      const f: CVert[] = [], b: CVert[] = [];
      for (let i = 0; i < poly.v.length; i++) {
        const j = (i + 1) % poly.v.length;
        const ti = types[i], tj = types[j];
        const vi = poly.v[i], vj = poly.v[j];
        if (ti !== BACK) f.push(vi);
        if (ti !== FRONT) b.push(ti !== BACK ? { p: vi.p.slice() as V3, n: vi.n.slice() as V3 } : vi);
        if ((ti | tj) === SPANNING) {
          const di = pn[0] * vi.p[0] + pn[1] * vi.p[1] + pn[2] * vi.p[2] - pw;
          const dj = pn[0] * vj.p[0] + pn[1] * vj.p[1] + pn[2] * vj.p[2] - pw;
          const t = di / (di - dj);
          const v: CVert = {
            p: [vi.p[0] + (vj.p[0] - vi.p[0]) * t, vi.p[1] + (vj.p[1] - vi.p[1]) * t, vi.p[2] + (vj.p[2] - vi.p[2]) * t],
            n: [vi.n[0] + (vj.n[0] - vi.n[0]) * t, vi.n[1] + (vj.n[1] - vi.n[1]) * t, vi.n[2] + (vj.n[2] - vi.n[2]) * t],
          };
          f.push(v);
          b.push({ p: v.p.slice() as V3, n: v.n.slice() as V3 });
        }
      }
      if (f.length >= 3) front.push({ v: f, n: poly.n, w: poly.w });
      if (b.length >= 3) back.push({ v: b, n: poly.n, w: poly.w });
      break;
    }
  }
}

function cFlip(poly: CPoly): CPoly {
  return {
    v: poly.v.slice().reverse().map((v) => ({ p: v.p, n: [-v.n[0], -v.n[1], -v.n[2]] as V3 })),
    n: [-poly.n[0], -poly.n[1], -poly.n[2]], w: -poly.w,
  };
}

function bspNew(): BSP { return { n: null, w: 0, front: null, back: null, polys: [] }; }

function bspBuild(node: BSP, polys: CPoly[], eps: number) {
  if (!polys.length) return;
  if (!node.n) { node.n = polys[0].n.slice() as V3; node.w = polys[0].w; }
  const front: CPoly[] = [], back: CPoly[] = [];
  for (const p of polys) cSplit(node.n, node.w, p, eps, node.polys, node.polys, front, back);
  if (front.length) { if (!node.front) node.front = bspNew(); bspBuild(node.front, front, eps); }
  if (back.length) { if (!node.back) node.back = bspNew(); bspBuild(node.back, back, eps); }
}

function bspInvert(node: BSP) {
  node.polys = node.polys.map(cFlip);
  if (node.n) { node.n = [-node.n[0], -node.n[1], -node.n[2]]; node.w = -node.w; }
  if (node.front) bspInvert(node.front);
  if (node.back) bspInvert(node.back);
  const t = node.front; node.front = node.back; node.back = t;
}

function bspClipPolys(node: BSP, polys: CPoly[], eps: number): CPoly[] {
  if (!node.n) return polys.slice();
  let front: CPoly[] = [], back: CPoly[] = [];
  for (const p of polys) cSplit(node.n, node.w, p, eps, front, back, front, back);
  if (node.front) front = bspClipPolys(node.front, front, eps);
  back = node.back ? bspClipPolys(node.back, back, eps) : [];
  return front.concat(back);
}

function bspClipTo(node: BSP, other: BSP, eps: number) {
  node.polys = bspClipPolys(other, node.polys, eps);
  if (node.front) bspClipTo(node.front, other, eps);
  if (node.back) bspClipTo(node.back, other, eps);
}

function bspAll(node: BSP, out: CPoly[] = []): CPoly[] {
  out.push(...node.polys);
  if (node.front) bspAll(node.front, out);
  if (node.back) bspAll(node.back, out);
  return out;
}

function toPolys(pos: Float32Array, idx: Uint32Array): CPoly[] {
  const out: CPoly[] = [];
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const pa: V3 = [pos[a], pos[a + 1], pos[a + 2]], pb: V3 = [pos[b], pos[b + 1], pos[b + 2]], pc: V3 = [pos[c], pos[c + 1], pos[c + 2]];
    const pl = cPlane(pa, pb, pc);
    if (!pl) continue;
    out.push({ v: [{ p: pa, n: pl.n }, { p: pb, n: pl.n }, { p: pc, n: pl.n }], n: pl.n, w: pl.w });
  }
  return out;
}

export type BooleanOp = "union" | "subtract" | "intersect";

export function csgArrays(A: { pos: Float32Array; idx: Uint32Array }, B: { pos: Float32Array; idx: Uint32Array }, op: BooleanOp)
  : { pos: Float32Array; idx: Uint32Array } {
  let lo = Infinity, hi = -Infinity;
  for (const p of [A.pos, B.pos]) for (let i = 0; i < p.length; i++) { if (p[i] < lo) lo = p[i]; if (p[i] > hi) hi = p[i]; }
  const eps = CSG_EPS * Math.max(1e-6, hi - lo);
  const a = bspNew(), b = bspNew();
  bspBuild(a, toPolys(A.pos, A.idx), eps);
  bspBuild(b, toPolys(B.pos, B.idx), eps);
  if (op === "union") {
    bspClipTo(a, b, eps); bspClipTo(b, a, eps); bspInvert(b); bspClipTo(b, a, eps); bspInvert(b);
    bspBuild(a, bspAll(b), eps);
  } else if (op === "subtract") {
    bspInvert(a); bspClipTo(a, b, eps); bspClipTo(b, a, eps); bspInvert(b); bspClipTo(b, a, eps); bspInvert(b);
    bspBuild(a, bspAll(b), eps); bspInvert(a);
  } else {
    bspInvert(a); bspClipTo(b, a, eps); bspInvert(b); bspClipTo(a, b, eps); bspClipTo(b, a, eps);
    bspBuild(a, bspAll(b), eps); bspInvert(a);
  }
  const P: number[] = [], I: number[] = [];
  for (const poly of bspAll(a)) {
    const base = P.length / 3;
    for (const v of poly.v) P.push(v.p[0], v.p[1], v.p[2]);
    for (let i = 2; i < poly.v.length; i++) I.push(base, base + i - 1, base + i);
  }
  // The cuts leave every polygon with its own vertices; welding at the working tolerance gives
  // back shared edges, which is what `check` and `smooth` need to see a surface rather than shards.
  const w = weldArrays(Float32Array.from(P), Uint32Array.from(I), eps);
  return { pos: w.pos, idx: w.idx };
}

// ------------------------------------------------------------------ isosurface
//
// A skin over a scalar field: what marching cubes does, done with naive surface nets instead.
// Same job — inside is where the field is below the level, the surface is where it crosses —
// with no lookup tables at all: one vertex per crossed cell, placed at the mean of the crossings
// on its edges, and one quad per crossed grid edge. The result is closed and manifold wherever
// the field is inside the box, and smoother than marching cubes' output for the same grid,
// which is what an organic body wants. `blobField` turns a handful of spheres into such a field.

export function isosurfaceArrays(field: (x: number, y: number, z: number) => number, min: V3, max: V3,
  res: V3 | number = 32, iso = 0): { pos: Float32Array; idx: Uint32Array } {
  const R: V3 = typeof res === "number" ? [res, res, res] : res;
  const nx = Math.max(2, Math.round(R[0])), ny = Math.max(2, Math.round(R[1])), nz = Math.max(2, Math.round(R[2]));
  const hx = (max[0] - min[0]) / nx, hy = (max[1] - min[1]) / ny, hz = (max[2] - min[2]) / nz;
  const sx = nx + 1, sy = ny + 1, sz = nz + 1;
  const S = new Float32Array(sx * sy * sz);
  const si = (i: number, j: number, k: number) => i + sx * (j + sy * k);
  for (let k = 0; k < sz; k++) for (let j = 0; j < sy; j++) for (let i = 0; i < sx; i++) {
    S[si(i, j, k)] = field(min[0] + i * hx, min[1] + j * hy, min[2] + k * hz) - iso;
  }
  const cellIndex = new Int32Array(nx * ny * nz).fill(-1);
  const ci = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  const pos: number[] = [];
  // Corner c0..c7 = (i+dx, j+dy, k+dz) with dx = bit0, dy = bit1, dz = bit2; the twelve edges.
  const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  const corner = new Float32Array(8);
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    let mask = 0;
    for (let c = 0; c < 8; c++) {
      const v = S[si(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))];
      corner[c] = v;
      if (v < 0) mask |= 1 << c;
    }
    if (mask === 0 || mask === 255) continue;
    let ax = 0, ay = 0, az = 0, cnt = 0;
    for (const [a, b] of E) {
      const va = corner[a], vb = corner[b];
      if ((va < 0) === (vb < 0)) continue;
      const t = va / (va - vb);
      const x0 = a & 1, y0 = (a >> 1) & 1, z0 = (a >> 2) & 1;
      const x1 = b & 1, y1 = (b >> 1) & 1, z1 = (b >> 2) & 1;
      ax += x0 + (x1 - x0) * t; ay += y0 + (y1 - y0) * t; az += z0 + (z1 - z0) * t;
      cnt++;
    }
    cellIndex[ci(i, j, k)] = pos.length / 3;
    pos.push(min[0] + (i + ax / cnt) * hx, min[1] + (j + ay / cnt) * hy, min[2] + (k + az / cnt) * hz);
  }
  const idx: number[] = [];
  // For every grid edge with a crossing, the four cells around it make a quad. The cell offsets
  // follow one pattern rotated through the axes, so all three orientations agree: counter-
  // clockwise seen from the positive axis when the inside is at the edge's first sample.
  const Q = [[-1, -1], [0, -1], [0, 0], [-1, 0]];
  const quad = (cells: number[], flip: boolean) => {
    if (cells.some((c) => c < 0)) return;
    const [a, b, c, d] = flip ? [cells[0], cells[3], cells[2], cells[1]] : cells;
    idx.push(a, b, c, a, c, d);
  };
  for (let k = 0; k < sz; k++) for (let j = 0; j < sy; j++) for (let i = 0; i < sx; i++) {
    const s0 = S[si(i, j, k)];
    if (i < nx && j > 0 && k > 0 && j < ny && k < nz) {
      const s1 = S[si(i + 1, j, k)];
      if ((s0 < 0) !== (s1 < 0)) quad(Q.map(([u, v]) => cellIndex[ci(i, j + u, k + v)]), s0 >= 0);
    }
    if (j < ny && k > 0 && i > 0 && k < nz && i < nx) {
      const s1 = S[si(i, j + 1, k)];
      if ((s0 < 0) !== (s1 < 0)) quad(Q.map(([u, v]) => cellIndex[ci(i + v, j, k + u)]), s0 >= 0);
    }
    if (k < nz && i > 0 && j > 0 && i < nx && j < ny) {
      const s1 = S[si(i, j, k + 1)];
      if ((s0 < 0) !== (s1 < 0)) quad(Q.map(([u, v]) => cellIndex[ci(i + u, j + v, k)]), s0 >= 0);
    }
  }
  return { pos: Float32Array.from(pos), idx: Uint32Array.from(idx) };
}

export interface Blob { p: V3; r: number }

/** Metaballs: below zero inside, zero on the skin, one sphere's worth of pull each. */
export function blobField(balls: Blob[]): (x: number, y: number, z: number) => number {
  return (x, y, z) => {
    let s = 0;
    for (const b of balls) {
      const dx = x - b.p[0], dy = y - b.p[1], dz = z - b.p[2];
      s += (b.r * b.r) / (dx * dx + dy * dy + dz * dz + 1e-9);
    }
    return 1 - s;
  };
}

/** The box that holds every ball with room for the blend, and a grid with `res` cells along its
 *  longest side. Returned so a caller can reuse the same box for a second pass. */
export function blobBounds(balls: Blob[], margin = 1.5, res = 48): { min: V3; max: V3; res: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const b of balls) for (let k = 0; k < 3; k++) {
    min[k] = Math.min(min[k], b.p[k] - b.r * margin);
    max[k] = Math.max(max[k], b.p[k] + b.r * margin);
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const big = Math.max(size[0], size[1], size[2]) || 1;
  const r: V3 = [Math.max(4, Math.round((res * size[0]) / big)), Math.max(4, Math.round((res * size[1]) / big)), Math.max(4, Math.round((res * size[2]) / big))];
  return { min, max, res: r };
}

// ------------------------------------------------------------------ inverse kinematics
//
// FABRIK: forward and backward reaching. A chain of joints, a fixed root, a target for the tip;
// each pass slides the joints along the lines to their neighbours so every segment keeps its
// length. It converges in a handful of passes, never explodes, and needs no Jacobian — which is
// why it is the solver in most game engines' feet and hands. Positions only: turning them back
// into bone rotations is the rig's job (`solveChain` in rig.ts).

export function fabrik(joints: V3[], target: V3, opts: { iterations?: number; tolerance?: number } = {})
  : { joints: V3[]; reached: boolean; distance: number } {
  const n = joints.length;
  const out = joints.map((j) => j.slice() as V3);
  if (n < 2) return { joints: out, reached: false, distance: Infinity };
  const lens: number[] = [];
  let total = 0;
  for (let i = 0; i < n - 1; i++) {
    const l = Math.hypot(out[i + 1][0] - out[i][0], out[i + 1][1] - out[i][1], out[i + 1][2] - out[i][2]);
    lens.push(l); total += l;
  }
  const root = out[0].slice() as V3;
  const iterations = opts.iterations ?? 16;
  const tol = opts.tolerance ?? total * 1e-4;
  const dist = (a: V3, b: V3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const towards = (from: V3, to: V3, l: number): V3 => {
    const d = dist(from, to) || 1e-12;
    const t = l / d;
    return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t];
  };
  if (dist(root, target) >= total) {
    // Out of reach: the chain points at the target, fully extended.
    for (let i = 0; i < n - 1; i++) out[i + 1] = towards(out[i], target, lens[i]);
    return { joints: out, reached: false, distance: dist(out[n - 1], target) };
  }
  let d = dist(out[n - 1], target);
  for (let it = 0; it < iterations && d > tol; it++) {
    out[n - 1] = target.slice() as V3;
    for (let i = n - 2; i >= 0; i--) out[i] = towards(out[i + 1], out[i], lens[i]);
    out[0] = root.slice() as V3;
    for (let i = 0; i < n - 1; i++) out[i + 1] = towards(out[i], out[i + 1], lens[i]);
    d = dist(out[n - 1], target);
  }
  return { joints: out, reached: d <= tol, distance: d };
}

// The modelling tools live in model.ts and ride along in this bundle, so `forge-ops.js` is one
// import for everything: subsurf, bevel, unwrap, the bakes, heat weights, remesh, relax.
export * from "./model";

// ------------------------------------------------------------------ a scene, by name
//
// Everything the editor saves is keyed by NAME, because a name is the only thing that survives
// running the code again. These three functions are the other half of that promise: the same
// keys the editor uses, computed anywhere; the modifier stack, applied anywhere; and the whole
// sidecar, applied to a freshly built scene by the game itself. Without them an edit made in the
// editor would only ever exist in the editor.

/**
 * A stable key for every object under a root. A unique name is its own key; a repeated name gets
 * Blender's `.001` suffix in traversal order; an unnamed object falls back to its index path,
 * which survives a rebuild of the same code. The editor and `applyEdits` both use this, so a key
 * written by one is always found by the other.
 */
export function stableKeys(root: any): Map<any, string> {
  const keys = new Map<any, string>();
  const counts = new Map<string, number>();
  // By `children`, not by `traverse`: a three Object3D has both, a PlayCanvas entity has only the
  // first, and the keys have to be the same function for both or the sidecar means two things.
  walkTree(root, (o) => { if (o !== root && o.name) counts.set(o.name, (counts.get(o.name) || 0) + 1); });
  const used = new Map<string, number>();
  const walk = (o: any, path: string) => {
    if (o !== root) {
      const n: string = o.name || "";
      if (n && counts.get(n) === 1) keys.set(o, n);
      else if (n) { const i = used.get(n) || 0; used.set(n, i + 1); keys.set(o, n + "." + String(i).padStart(3, "0")); }
      else keys.set(o, path);
    }
    (o.children || []).forEach((c: any, i: number) => walk(c, path + "/" + i));
  };
  walk(root, "");
  return keys;
}

/** Every node under (and including) a root, engine-neutral. */
export function walkTree(o: any, cb: (o: any) => void) {
  cb(o);
  for (const c of o?.children || []) walkTree(c, cb);
}

/** One modifier, run over one geometry (or, for `skin`, a whole object). Null for an unknown op. */
export function applyMod(ops: Ops, m: { op: string; args?: Record<string, any> }, geo: any, object?: any): any {
  const a = m.args || {};
  const num = (k: string, d: number) => (typeof a[k] === "number" ? (a[k] as number) : d);
  switch (m.op) {
    case "weld": return ops.weld(geo, num("tol", 1e-3));
    case "smooth": return ops.smooth(geo, num("angle", 40));
    case "subdivide": return ops.subdivide(geo, num("levels", 1));
    case "mirror": return ops.mirror(geo, (num("axis", 0) as 0 | 1 | 2), a.weld !== false);
    case "solidify": return ops.solidify(geo, num("thickness", 0.05));
    case "displace": return ops.displace(geo, num("amp", 0.05), num("freq", 3), num("octaves", 3), num("seed", 1));
    case "simplify": return ops.simplify(geo, num("cell", 0.05));
    case "flip": return ops.flip(geo);
    case "skin": return ops.skin(object || geo, { tol: num("tol", 1e-3), angle: num("angle", 40), subdivide: num("levels", 0) });
    case "subsurf": return ops.subsurf(geo, num("levels", 1), { creaseAngle: num("crease", 0), sharpness: num("sharp", 99) });
    case "bevel": return ops.bevel(geo, { width: num("width", 0.05), segments: num("segments", 3), angle: num("angle", 30) });
    case "unwrap": return ops.unwrap(geo, { angle: num("angle", 66), margin: num("margin", 0.02) });
    case "remesh": return ops.remesh(geo, { res: num("res", 48) });
    case "relax": return ops.relax(geo, { iterations: num("iterations", 5) });
    default: return null;
  }
}

const OVERRIDE_NUMBERS = ["roughness", "metalness", "intensity", "distance", "angle", "penumbra", "decay", "fov", "near", "far", "zoom"];

export interface AppliedEdits { parts: number; mods: number; missing: string[]; errors: string[] }

import {
  bakeAO, bakeCurvature, bakeNormalMap, bevelArrays, heatWeightsArrays, relaxArrays, remeshArrays, subdivideCC, unwrapArrays,
  type Baked,
} from "./model";

/**
 * Put a sidecar back on top of a freshly built scene. What a game calls right after `build()`,
 * so the moves, hides, colours and modifiers made in the editor reach the player.
 *
 *   const root = build(THREE);
 *   applyEdits(root, await (await fetch('./scene.edits.json')).json(), makeOps(THREE));
 *
 * Overrides first, then the stack, in that order for a reason: a merge bakes world transforms,
 * so a modifier that ran before a move would weld the model in the wrong pose.
 */
// ---------------------------------------------------------------------------
// PLACING THINGS
//
// A viewer shows what the code made. An editor lets you put something there that the code did
// not. Those are different operations and only the first one existed.
//
// The problem a procedural game sets is that there is no scene file to write into: the world is
// a function, and next reload it runs again and your rock is gone. So a placement is not stored
// in the scene — it is stored BESIDE it, in the same sidecar that already holds "move this part,
// hide that one", and it is re-applied after the code has built the world. That is the only shape
// that survives a game whose level is a program.
//
// A reference says WHAT to place, never a live object, because the sidecar is JSON on disk:
//
//   {kind:'primitive', shape:'box',  color:'#88aa44'}      nothing needed from the project
//   {kind:'code',  file:'src/dinos.js', export:'buildDino'} the game's own builder, called
//   {kind:'model', url:'assets/rock.glb'}                   a file the game ships
//   {kind:'image', url:'assets/leaf.png'}                   a sprite, upright, alpha kept
//
// `resolve` is supplied by the caller and not by this file, because the editor reaches a module
// through the Studio's own proxy and a running game reaches it relative to itself. Same document,
// two hosts, one applier.
// ---------------------------------------------------------------------------

export interface PlacedRef {
  kind: "primitive" | "code" | "model" | "image" | "clone";
  shape?: string;
  color?: string;
  file?: string;
  export?: string;
  url?: string;
  args?: any[];
  /** clone: the stable key of an object the game's own code built. The document cannot hold a
   *  copy of a mesh, but it can hold "another one of THAT", and the applier makes it after the
   *  game has built the original. */
  of?: string;
  /** spec: which game inside the workspace owns the file, which table it came from and which
   *  entry. The entry is found by its own id at build time, because the table it was declared in
   *  is very often a module-private const the game never exports. */
  root?: string;
  table?: string;
  key?: string;
  index?: number;
  deps?: string[];
  /** True when this is one entry of a table rather than a whole exported builder. */
  spec?: boolean;
}

export interface PlacedItem {
  id: string;
  name: string;
  ref: PlacedRef;
  pos: [number, number, number];
  rot: [number, number, number];
  scale: [number, number, number];
}

export const PRIMITIVES = ["box", "sphere", "cylinder", "cone", "plane", "torus",
                           "pointLight", "spotLight", "dirLight"] as const;

/** The shapes an editor can place with nothing but the engine — a cube to block out a level with,
 *  and the three lights, because a scene you cannot light is a scene you cannot judge. */
export function makePrimitive(T: any, shape: string, color = "#9aa7b8"): any {
  const mat = () => new T.MeshStandardMaterial({ color, roughness: 0.7, metalness: 0.05 });
  switch (shape) {
    case "sphere": return new T.Mesh(new T.SphereGeometry(0.5, 32, 20), mat());
    case "cylinder": return new T.Mesh(new T.CylinderGeometry(0.5, 0.5, 1, 28), mat());
    case "cone": return new T.Mesh(new T.ConeGeometry(0.5, 1, 28), mat());
    case "plane": {
      const m = new T.Mesh(new T.PlaneGeometry(1, 1),
                           new T.MeshStandardMaterial({ color, side: T.DoubleSide, roughness: 0.9 }));
      m.rotation.x = -Math.PI / 2;
      return m;
    }
    case "torus": return new T.Mesh(new T.TorusGeometry(0.4, 0.16, 16, 40), mat());
    case "pointLight": { const l = new T.PointLight(color, 2, 0, 2); l.castShadow = true; return l; }
    case "spotLight": { const l = new T.SpotLight(color, 4, 0, Math.PI / 6, 0.4, 2); l.castShadow = true; return l; }
    case "dirLight": { const l = new T.DirectionalLight(color, 1.4); l.castShadow = true; return l; }
    default: return new T.Mesh(new T.BoxGeometry(1, 1, 1), mat());
  }
}

/** A picture standing up in the world: one quad, alpha kept, lit flatly so a sprite reads as art
 *  rather than as a surface. Two-sided, because a flat thing seen from behind should not vanish. */
export function makeSprite(T: any, url: string): any {
  const tex = new T.TextureLoader().load(url);
  tex.colorSpace = (T as any).SRGBColorSpace || tex.colorSpace;
  const m = new T.Mesh(new T.PlaneGeometry(1, 1),
                       new T.MeshBasicMaterial({ map: tex, transparent: true, alphaTest: 0.02,
                                                 side: T.DoubleSide, toneMapped: false }));
  m.userData.studioSprite = url;
  return m;
}

/** Put the placements into the scene. Returns what it managed to place and what it could not.
 *
 *  Every placed object is marked, and the mark is what makes the difference between "delete" and
 *  "hide" later: a thing the editor added can really be removed, and a thing the game's own code
 *  built can only be hidden, because the code will build it again on the next run. */
export async function applyPlaced(
  root: any, placed: PlacedItem[] | undefined, T: any,
  resolve: (ref: PlacedRef) => Promise<any>,
): Promise<{ added: number; errors: string[] }> {
  const out = { added: 0, errors: [] as string[] };
  if (!root || !Array.isArray(placed) || !placed.length) return out;
  for (const it of placed) {
    if (!it || !it.ref) continue;
    let obj: any = null;
    try {
      obj = it.ref.kind === "primitive" ? makePrimitive(T, it.ref.shape || "box", it.ref.color)
          : it.ref.kind === "image" && it.ref.url ? makeSprite(T, it.ref.url)
          : it.ref.kind === "clone" ? cloneOf(root, it.ref.of || "")
          : await resolve(it.ref);
    } catch (e: any) {
      out.errors.push(`${it.name || it.id}: ${e?.message || e}`);
      continue;
    }
    if (!obj) { out.errors.push(`${it.name || it.id}: nothing came back`); continue; }
    obj.name = it.name || obj.name || it.id;
    if (it.pos) obj.position.set(it.pos[0], it.pos[1], it.pos[2]);
    if (it.rot) obj.rotation.set(it.rot[0], it.rot[1], it.rot[2]);
    if (it.scale) obj.scale.set(it.scale[0], it.scale[1], it.scale[2]);
    obj.userData.studioPlaced = it.id;
    root.add(obj);
    out.added++;
  }
  return out;
}

/** Another one of the object the game calls `key`. Geometry and materials are shared by clone(),
 *  so a hundred copies of one rock cost one rock. */
function cloneOf(root: any, key: string): any {
  if (!key) return null;
  for (const [o, k] of stableKeys(root)) {
    if (k === key) return o.clone(true);
  }
  return null;
}

/** Was this object put here by the editor, or by the game? The answer decides whether "delete"
 *  can mean delete. */
export function placedIdOf(o: any): string {
  for (let n = o; n; n = n.parent) {
    const id = n.userData?.studioPlaced;
    if (id) return String(id);
  }
  return "";
}

export function applyEdits(root: any, edits: any, ops?: Ops, T?: any): AppliedEdits {
  const out: AppliedEdits = { parts: 0, mods: 0, missing: [], errors: [] };
  if (!root?.traverse) return out;
  applyWorld(root, edits?.world, out, T);
  const byKey = new Map<string, any>();
  for (const [o, k] of stableKeys(root)) byKey.set(k, o);
  for (const [key, o] of Object.entries<any>(edits?.parts || {})) {
    const t = byKey.get(key);
    if (!t) { out.missing.push(key); continue; }
    if (o.pos) t.position.set(o.pos[0], o.pos[1], o.pos[2]);
    if (o.rot) t.rotation.set(o.rot[0], o.rot[1], o.rot[2]);
    if (o.scale) t.scale.set(o.scale[0], o.scale[1], o.scale[2]);
    if (o.hidden !== undefined) t.visible = !o.hidden;
    if (typeof o.shadow === "boolean") t.castShadow = o.shadow;
    if (o.color && t.isLight && t.color?.set) t.color.set(o.color);
    for (const k of OVERRIDE_NUMBERS) if (typeof o[k] === "number" && k in t) t[k] = o[k];
    if (t.isCamera) t.updateProjectionMatrix?.();
    if (!t.isLight && (o.color || o.roughness !== undefined || o.metalness !== undefined)) {
      t.traverse((c: any) => {
        for (const m of Array.isArray(c.material) ? c.material : c.material ? [c.material] : []) {
          if (o.color && m.color?.set) m.color.set(o.color);
          if (o.roughness !== undefined && "roughness" in m) m.roughness = o.roughness;
          if (o.metalness !== undefined && "metalness" in m) m.metalness = o.metalness;
        }
      });
    }
    out.parts++;
  }
  root.updateMatrixWorld?.(true);
  const mods: any[] = Array.isArray(edits?.mods) ? edits.mods.filter((m: any) => m && !m.off) : [];
  if (mods.length && !ops) { out.errors.push("the stack needs the operations: pass makeOps(THREE)"); return out; }
  for (const m of mods) {
    try {
      // A modifier on the whole asset runs on every part in place — Blender's per-object stack —
      // so the parts keep their names, materials and bakes. Only the operations whose whole point
      // is the UNION of the parts merge them first: skin and remesh.
      const perMesh = !!m.target || !(m.op === "skin" || m.op === "remesh");
      if (perMesh) {
        const o = m.target ? byKey.get(m.target) : root;
        if (!o) { out.missing.push(m.target); continue; }
        let touched = 0;
        o.traverse((c: any) => {
          if (!c.isMesh || !c.geometry) return;
          const next = applyMod(ops!, m, c.geometry);
          if (!next) return;
          c.geometry.dispose?.();
          c.geometry = next;
          touched++;
        });
        if (!touched) { out.errors.push(m.op + ": " + m.target + " holds no mesh"); continue; }
      } else {
        const merged = ops!.merge(root);
        const next = applyMod(ops!, m, merged, root);
        if (!next) { out.errors.push(m.op + ": produced nothing"); continue; }
        // There is no three here to make a Mesh with, and there does not need to be: the first
        // mesh in the tree is one, and a childless clone of it is a Mesh with its class intact.
        let proto: any = null;
        root.traverse((c: any) => { if (!proto && c.isMesh) proto = c; });
        if (!proto) { out.errors.push(m.op + ": nothing in the tree is a mesh"); continue; }
        const mesh = proto.clone(false);
        mesh.geometry = next;
        mesh.name = "merged";
        mesh.position.set(0, 0, 0);
        mesh.rotation.set(0, 0, 0);
        mesh.scale.set(1, 1, 1);
        // Lights and cameras are not geometry and survive the merge; everything else is now
        // inside the one mesh. The first material found is kept, because a merge has no way to
        // keep several and painting the whole model grey would be a worse surprise than one colour.
        const keep = root.children.filter((c: any) => c.isLight || c.isCamera);
        for (const c of root.children.slice()) root.remove(c);
        root.add(mesh, ...keep);
      }
      out.mods++;
    } catch (e: any) {
      out.errors.push(m.op + ": " + String(e?.message || e).slice(0, 160));
    }
  }
  return out;
}

/**
 * The world half of a sidecar: background and fog, onto the Scene in the tree.
 *
 * Works without three when the scene already has a Color or a Fog to change in place; MAKING a
 * fog where there was none needs the constructors, so pass THREE for that and the error says so.
 */
export function applyWorld(root: any, w: any, out?: AppliedEdits, T?: any) {
  if (!w || typeof w !== "object") return;
  let sc: any = root.isScene ? root : null;
  if (!sc) root.traverse((o: any) => { if (!sc && o.isScene) sc = o; });
  if (!sc) { out?.errors.push("world: nothing in the tree is a Scene"); return; }
  if (typeof w.background === "string") {
    if (sc.background?.isColor) sc.background.set(w.background);
    else if (T?.Color) sc.background = new T.Color(w.background);
    else out?.errors.push("world: no Color to set the background on; pass THREE");
  }
  if (w.fog === null) sc.fog = null;
  else if (w.fog && typeof w.fog === "object") {
    const f = w.fog;
    const wantExp = f.type === "exp2";
    const have = sc.fog;
    const sameKind = have && (wantExp ? !!have.isFogExp2 : !!have.isFog);
    if (sameKind) {
      have.color.set(f.color);
      if (wantExp) { if (typeof f.density === "number") have.density = f.density; }
      else { if (typeof f.near === "number") have.near = f.near; if (typeof f.far === "number") have.far = f.far; }
    } else if (T?.Fog && T?.FogExp2) {
      sc.fog = wantExp ? new T.FogExp2(f.color, f.density ?? 0.05) : new T.Fog(f.color, f.near ?? 1, f.far ?? 100);
    } else {
      out?.errors.push("world: no fog of that kind to change in place; pass THREE to make one");
    }
  }
}

// ------------------------------------------------------------------ playcanvas
//
// The other engine this Studio builds in, given the same editor. Nothing here imports PlayCanvas:
// entities are read by duck type, so this runs inside a game page, inside the Studio's own hidden
// app, or in a test with a fake tree. Three pieces, mirror images of the three.js ones:
//
//   pcSnapshot(entity)   the entity tree as plain JSON — transforms, meshes as flat arrays,
//                        materials, lights, cameras, the scene's world. What the editor mirrors.
//   pcApply(entity, e)   the SAME sidecar the editor writes, applied to PlayCanvas entities by the
//                        same stable keys. What the game calls after it builds, or the live link
//                        calls while it runs.
//   makeOpsPc(pc, dev)   the modifier stack on pc.Mesh: the array algorithms are shared, only the
//                        read and write of a mesh differ.
//
// Two conventions to know. A PlayCanvas light shines down its entity's NEGATIVE Y; three's shines
// at a target, so the mirror hangs a target under the entity at (0,-1,0). And a sidecar rotation is
// a three-style XYZ euler in radians, so it is turned into a quaternion here with three's own
// formula rather than handed to setLocalEulerAngles, whose order and units differ.

export interface PcSnapMaterial {
  name?: string; color: V3; metalness: number; roughness: number; emissive?: V3;
  opacity?: number; transparent?: boolean; doubleSided?: boolean; unlit?: boolean; map?: string;
}
export interface PcSnapMesh {
  positions: number[]; normals?: number[]; uvs?: number[]; colors?: number[]; indices?: number[];
  /** The mesh node relative to its entity, column-major, when they are not the same node. */
  local?: number[];
  material: PcSnapMaterial;
}
export interface PcSnapLight {
  type: "directional" | "point" | "spot"; color: V3; intensity: number; range: number;
  inner: number; outer: number; shadows: boolean; enabled: boolean;
}
export interface PcSnapCamera {
  fov: number; near: number; far: number; ortho: boolean; orthoHeight: number; clearColor?: V3;
}
export interface PcSnapEntity {
  name: string; enabled: boolean; pos: V3; rot: [number, number, number, number]; scale: V3;
  meshes?: PcSnapMesh[]; light?: PcSnapLight; camera?: PcSnapCamera; children: PcSnapEntity[];
}
export interface PcSnapshot {
  engine: "playcanvas";
  root: PcSnapEntity;
  world: { ambient?: V3; background?: V3; fog?: { type: "linear" | "exp2"; color: V3; start?: number; end?: number; density?: number } | null } | null;
  counts: { entities: number; meshes: number; triangles: number };
}

const col3 = (c: any, d: V3 = [0.8, 0.8, 0.8]): V3 => (c && typeof c.r === "number" ? [c.r, c.g, c.b] : d);

export function pcSnapshot(root: any, opts: { textures?: boolean; maxTexture?: number; app?: any } = {}): PcSnapshot {
  const counts = { entities: 0, meshes: 0, triangles: 0 };
  let clearColor: V3 | undefined;
  const takeMaterial = (m: any): PcSnapMaterial => {
    if (!m) return { color: [0.8, 0.8, 0.8], metalness: 0, roughness: 0.6 };
    const out: PcSnapMaterial = {
      name: m.name || undefined,
      color: col3(m.diffuse || m.color),
      metalness: m.useMetalness === false ? 0 : typeof m.metalness === "number" ? m.metalness : 0,
      roughness: typeof m.gloss === "number" ? 1 - m.gloss : typeof m.shininess === "number" ? 1 - m.shininess / 100 : 0.6,
    };
    if (m.emissive && (m.emissive.r || m.emissive.g || m.emissive.b)) {
      const k = typeof m.emissiveIntensity === "number" ? m.emissiveIntensity : 1;
      out.emissive = [m.emissive.r * k, m.emissive.g * k, m.emissive.b * k];
    }
    if (typeof m.opacity === "number" && m.opacity < 1) out.opacity = m.opacity;
    // BLEND_NONE is 3 in every PlayCanvas since 1.0; anything else blends.
    if ((typeof m.blendType === "number" && m.blendType !== 3) || (out.opacity !== undefined)) out.transparent = true;
    if (m.cull === 0) out.doubleSided = true;
    if (m.useLighting === false || (!m.diffuse && m.color)) out.unlit = true;
    if (opts.textures !== false && m.diffuseMap && typeof document !== "undefined") {
      try {
        const src = m.diffuseMap.getSource ? m.diffuseMap.getSource() : m.diffuseMap._levels?.[0];
        if (src && (src.width || src.naturalWidth)) {
          const max = opts.maxTexture || 1024;
          const w = Math.min(max, src.width || src.naturalWidth), h = Math.min(max, src.height || src.naturalHeight);
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          c.getContext("2d")!.drawImage(src, 0, 0, w, h);
          out.map = c.toDataURL("image/png");
        }
      } catch { /* a texture that cannot be read back is left out, not fatal */ }
    }
    return out;
  };
  const takeMesh = (mi: any, e: any): PcSnapMesh | null => {
    const mesh = mi?.mesh;
    if (!mesh || typeof mesh.getPositions !== "function") return null;
    const positions: number[] = [];
    if (!mesh.getPositions(positions) || !positions.length) return null;
    const out: PcSnapMesh = { positions, material: takeMaterial(mi.material) };
    const normals: number[] = [];
    if (typeof mesh.getNormals === "function" && mesh.getNormals(normals) && normals.length === positions.length) out.normals = normals;
    const uvs: number[] = [];
    if (typeof mesh.getUvs === "function" && mesh.getUvs(0, uvs) && uvs.length) out.uvs = uvs;
    const colors: number[] = [];
    if (typeof mesh.getColors === "function" && mesh.getColors(colors) && colors.length) {
      let big = 0;
      for (const v of colors) if (v > big) big = v;
      out.colors = big > 1 ? colors.map((v) => v / 255) : colors;
    }
    const indices: number[] = [];
    if (typeof mesh.getIndices === "function" && mesh.getIndices(indices) && indices.length) out.indices = indices;
    if (mi.node && mi.node !== e && mi.node.getWorldTransform && e.getWorldTransform) {
      const ew = Array.from(e.getWorldTransform().data as ArrayLike<number>);
      const nw = Array.from(mi.node.getWorldTransform().data as ArrayLike<number>);
      const inv = mat4Invert(ew);
      if (inv) out.local = mat4Mul(inv, nw);
    }
    counts.meshes++;
    counts.triangles += Math.round((out.indices ? out.indices.length : positions.length / 3) / 3);
    return out;
  };
  const take = (e: any): PcSnapEntity => {
    counts.entities++;
    const p = e.getLocalPosition ? e.getLocalPosition() : { x: 0, y: 0, z: 0 };
    const q = e.getLocalRotation ? e.getLocalRotation() : { x: 0, y: 0, z: 0, w: 1 };
    const s = e.getLocalScale ? e.getLocalScale() : { x: 1, y: 1, z: 1 };
    const out: PcSnapEntity = {
      name: e.name || "", enabled: e.enabled !== false,
      pos: [p.x, p.y, p.z], rot: [q.x, q.y, q.z, q.w], scale: [s.x, s.y, s.z], children: [],
    };
    const mis = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
    const meshes: PcSnapMesh[] = [];
    for (const mi of mis) { const m = takeMesh(mi, e); if (m) meshes.push(m); }
    if (meshes.length) out.meshes = meshes;
    const l = e.light;
    if (l) {
      out.light = {
        type: l.type === "point" || l.type === "spot" ? l.type : "directional", color: col3(l.color, [1, 1, 1]),
        intensity: typeof l.intensity === "number" ? l.intensity : 1, range: typeof l.range === "number" ? l.range : 10,
        inner: typeof l.innerConeAngle === "number" ? l.innerConeAngle : 40, outer: typeof l.outerConeAngle === "number" ? l.outerConeAngle : 45,
        shadows: !!l.castShadows, enabled: l.enabled !== false,
      };
    }
    const c = e.camera;
    if (c) {
      out.camera = {
        fov: typeof c.fov === "number" ? c.fov : 45, near: typeof c.nearClip === "number" ? c.nearClip : 0.1,
        far: typeof c.farClip === "number" ? c.farClip : 1000, ortho: c.projection === 1,
        orthoHeight: typeof c.orthoHeight === "number" ? c.orthoHeight : 10,
      };
      if (c.clearColor && typeof c.clearColor.r === "number") { out.camera.clearColor = col3(c.clearColor); if (!clearColor) clearColor = out.camera.clearColor; }
    }
    for (const k of e.children || []) out.children.push(take(k));
    return out;
  };
  const rootSnap = take(root);
  // The scene's world, from the app the root belongs to.
  let world: PcSnapshot["world"] = null;
  const app = opts.app || root?._app || (root?.getApplication && root.getApplication());
  const sc = app?.scene;
  if (sc) {
    world = {};
    if (sc.ambientLight) world.ambient = col3(sc.ambientLight);
    let type = "", color: any = null, start = 0, end = 0, density = 0;
    if (typeof sc.fog === "string") { type = sc.fog; color = sc.fogColor; start = sc.fogStart; end = sc.fogEnd; density = sc.fogDensity; }
    else if (sc.fog && typeof sc.fog === "object") { type = sc.fog.type; color = sc.fog.color; start = sc.fog.start; end = sc.fog.end; density = sc.fog.density; }
    world.fog = !type || type === "none" ? null
      : type === "linear" ? { type: "linear", color: col3(color, [0.5, 0.5, 0.5]), start, end }
      : { type: "exp2", color: col3(color, [0.5, 0.5, 0.5]), density };
  }
  if (clearColor) { world = world || {}; world.background = clearColor; }
  return { engine: "playcanvas", root: rootSnap, world, counts };
}

/** three's own XYZ-order euler to quaternion, so a sidecar rotation means one thing in both engines. */
export function quatFromEulerXYZ(x: number, y: number, z: number): [number, number, number, number] {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 + s1 * s2 * c3,
    c1 * c2 * c3 - s1 * s2 * s3,
  ];
}

export function hexToRgb01(hex: string): V3 {
  const h = String(hex).replace(/^#/, "").padStart(6, "0").slice(-6);
  const n = parseInt(h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** The sidecar onto PlayCanvas entities. `ops` from makeOpsPc for a modifier stack; `pc` only
 *  for a whole-asset modifier, which has to make a MeshInstance and a render component. */
export function pcApply(root: any, edits: any, ops?: Ops, pc?: any): AppliedEdits {
  const out: AppliedEdits = { parts: 0, mods: 0, missing: [], errors: [] };
  if (!root) return out;
  const byKey = new Map<string, any>();
  for (const [o, k] of stableKeys(root)) byKey.set(k, o);
  const materialsOf = (e: any): any[] => {
    const mis = (e.render && e.render.meshInstances) || (e.model && e.model.meshInstances) || [];
    const set = new Set<any>();
    for (const mi of mis) if (mi.material) set.add(mi.material);
    return [...set];
  };
  for (const [key, o] of Object.entries<any>(edits?.parts || {})) {
    const t = byKey.get(key);
    if (!t) { out.missing.push(key); continue; }
    try {
      if (o.pos && t.setLocalPosition) t.setLocalPosition(o.pos[0], o.pos[1], o.pos[2]);
      if (o.rot && t.setLocalRotation) { const q = quatFromEulerXYZ(o.rot[0], o.rot[1], o.rot[2]); t.setLocalRotation(q[0], q[1], q[2], q[3]); }
      if (o.scale && t.setLocalScale) t.setLocalScale(o.scale[0], o.scale[1], o.scale[2]);
      if (o.hidden !== undefined) t.enabled = !o.hidden;
      const light = t.light, cam = t.camera;
      if (light) {
        if (o.color) { const c = hexToRgb01(o.color); light.color = light.color.set(c[0], c[1], c[2]); }
        if (typeof o.intensity === "number") light.intensity = o.intensity;
        if (typeof o.distance === "number") light.range = o.distance;
        if (typeof o.angle === "number") light.outerConeAngle = (o.angle * 180) / Math.PI;
        if (typeof o.penumbra === "number") light.innerConeAngle = light.outerConeAngle * (1 - o.penumbra);
        if (typeof o.shadow === "boolean") light.castShadows = o.shadow;
      }
      if (cam) {
        if (typeof o.fov === "number") cam.fov = o.fov;
        if (typeof o.near === "number") cam.nearClip = o.near;
        if (typeof o.far === "number") cam.farClip = o.far;
      }
      if (!light && (o.color || o.roughness !== undefined || o.metalness !== undefined)) {
        for (const m of materialsOf(t)) {
          if (o.color && m.diffuse?.set) { const c = hexToRgb01(o.color); m.diffuse.set(c[0], c[1], c[2]); }
          if (o.roughness !== undefined) { if ("gloss" in m) m.gloss = 1 - o.roughness; else if ("shininess" in m) m.shininess = (1 - o.roughness) * 100; }
          if (o.metalness !== undefined) { m.metalness = o.metalness; if ("useMetalness" in m) m.useMetalness = true; }
          m.update?.();
        }
      }
      out.parts++;
    } catch (e: any) {
      out.errors.push(key + ": " + String(e?.message || e).slice(0, 120));
    }
  }
  const w = edits?.world;
  if (w && typeof w === "object") {
    const app = root._app || (root.getApplication && root.getApplication());
    if (typeof w.background === "string") {
      const c = hexToRgb01(w.background);
      walkTree(root, (e) => { if (e.camera?.clearColor?.set) e.camera.clearColor = e.camera.clearColor.set(c[0], c[1], c[2], 1); });
    }
    const sc = app?.scene;
    if (sc && w.fog !== undefined) {
      const f = w.fog;
      const type = f === null ? "none" : f.type === "exp2" ? "exp2" : "linear";
      const c = f ? hexToRgb01(f.color) : null;
      if (sc.fog && typeof sc.fog === "object") {
        sc.fog.type = type;
        if (c) sc.fog.color.set(c[0], c[1], c[2]);
        if (f && typeof f.near === "number") sc.fog.start = f.near;
        if (f && typeof f.far === "number") sc.fog.end = f.far;
        if (f && typeof f.density === "number") sc.fog.density = f.density;
      } else {
        sc.fog = type;
        if (c && sc.fogColor?.set) sc.fogColor.set(c[0], c[1], c[2]);
        if (f && typeof f.near === "number") sc.fogStart = f.near;
        if (f && typeof f.far === "number") sc.fogEnd = f.far;
        if (f && typeof f.density === "number") sc.fogDensity = f.density;
      }
    } else if (!sc && w.fog !== undefined) {
      out.errors.push("world: fog needs the app; pass an entity that belongs to one");
    }
  }
  const mods: any[] = Array.isArray(edits?.mods) ? edits.mods.filter((m: any) => m && !m.off) : [];
  if (mods.length && !ops) { out.errors.push("the stack needs the operations: pass makeOpsPc(pc, device)"); return out; }
  for (const m of mods) {
    try {
      const perMesh = !!m.target || !(m.op === "skin" || m.op === "remesh");
      if (perMesh) {
        const e = m.target ? byKey.get(m.target) : root;
        if (!e) { out.missing.push(m.target); continue; }
        let touched = 0;
        walkTree(e, (n) => {
          const mis = (n.render && n.render.meshInstances) || (n.model && n.model.meshInstances) || [];
          for (const mi of mis) {
            const next = applyMod(ops!, m, mi.mesh);
            if (next) { mi.mesh = next; touched++; }
          }
        });
        if (!touched) { out.errors.push(m.op + ": " + m.target + " holds no mesh"); continue; }
      } else {
        if (!pc) { out.errors.push(m.op + ": a whole-asset modifier needs pc as well"); continue; }
        const merged = ops!.merge(root);
        const next = applyMod(ops!, m, merged, root);
        if (!next) { out.errors.push(m.op + ": produced nothing"); continue; }
        let mat: any = null;
        walkTree(root, (n) => { if (!mat) for (const mi of (n.render?.meshInstances || n.model?.meshInstances || [])) { if (mi.material) { mat = mi.material; break; } } });
        for (const c of (root.children || []).slice()) if (!c.light && !c.camera) c.destroy?.();
        const holder = new pc.Entity("merged");
        holder.addComponent("render", { meshInstances: [new pc.MeshInstance(next, mat || new pc.StandardMaterial())] });
        root.addChild(holder);
      }
      out.mods++;
    } catch (e: any) {
      out.errors.push(m.op + ": " + String(e?.message || e).slice(0, 160));
    }
  }
  return out;
}

/** The operations on pc.Mesh. The algorithms are the array functions above; only how a mesh is
 *  read and written differs from three, and `merge` bakes world transforms the same way. */
export function makeOpsPc(pc: any, device: any): Ops {
  const readMesh = (mesh: any): { pos: Float32Array; idx: Uint32Array } => {
    const P: number[] = [];
    if (!mesh?.getPositions || !mesh.getPositions(P)) return { pos: new Float32Array(0), idx: new Uint32Array(0) };
    const I: number[] = [];
    const pos = Float32Array.from(P);
    const idx = mesh.getIndices && mesh.getIndices(I) && I.length ? Uint32Array.from(I) : indexOf(pos, null);
    return { pos, idx };
  };
  const writeMesh = (pos: Float32Array, idx: Uint32Array | null, normal?: Float32Array, uv?: Float32Array): any => {
    const opts: any = {};
    if (idx) opts.indices = Array.from(idx);
    if (normal) opts.normals = Array.from(normal);
    else { const n = normalsFor(pos, idx || indexOf(pos, null)); opts.normals = Array.from(n); }
    if (uv) opts.uvs = Array.from(uv);
    return pc.createMesh(device, Array.from(pos), opts);
  };
  const read = (g: any) => (g?.getPositions ? readMesh(g) : { pos: new Float32Array(0), idx: new Uint32Array(0) });
  function merge(entity: any): any {
    const P: number[] = [];
    const I: number[] = [];
    entity.syncHierarchy?.();
    walkTree(entity, (n) => {
      if (n.enabled === false) return;
      const mis = (n.render?.meshInstances || n.model?.meshInstances || []);
      for (const mi of mis) {
        const { pos, idx } = readMesh(mi.mesh);
        if (!pos.length) continue;
        const m = (mi.node || n).getWorldTransform().data;
        const base = P.length / 3;
        for (let i = 0; i < pos.length; i += 3) {
          const x = pos[i], y = pos[i + 1], z = pos[i + 2];
          P.push(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        }
        for (let i = 0; i < idx.length; i++) I.push(base + idx[i]);
      }
    });
    return writeMesh(Float32Array.from(P), Uint32Array.from(I));
  }
  const ops: Ops = {
    merge,
    weld(geo, tol = 1e-3) { const { pos, idx } = read(geo); const w = weldArrays(pos, idx, tol); return writeMesh(w.pos, w.idx); },
    smooth(geo, angleDeg = 40) { const { pos, idx } = read(geo); const s = smoothCornerNormals(pos, idx, angleDeg); return writeMesh(s.pos, null, s.normal); },
    subdivide(geo, levels = 1) { const { pos, idx } = read(geo); const s = subdivideArrays(pos, idx, levels); return writeMesh(s.pos, s.idx); },
    mirror(geo, axis = 0, weldSeam = true) { const { pos, idx } = read(geo); const m = mirrorArrays(pos, idx, axis, weldSeam); return writeMesh(m.pos, m.idx); },
    array(geo, count, offset, weldJoins = false) { const { pos, idx } = read(geo); const a = arrayArrays(pos, idx, count, offset, weldJoins); return writeMesh(a.pos, a.idx); },
    deform(geo, kind, amount, axis = 1) { const { pos, idx } = read(geo); return writeMesh(deformArrays(pos, kind, amount, axis), idx); },
    displace(geo, amp, freq = 3, octaves = 3, seed = 1) { const { pos, idx } = read(geo); return writeMesh(displaceArrays(pos, normalsFor(pos, idx), amp, freq, octaves, seed), idx); },
    solidify(geo, thickness) { const { pos, idx } = read(geo); const s = solidifyArrays(pos, idx, normalsFor(pos, idx), thickness); return writeMesh(s.pos, s.idx); },
    scatter(geo, count, seed = 1) { const { pos, idx } = read(geo); return scatterArrays(pos, idx, count, seed); },
    uv(geo, mode = "box", scale = 1) { const { pos, idx } = read(geo); return writeMesh(pos, idx, undefined, uvArrays(pos, idx, mode, scale)); },
    simplify(geo, cell) { const { pos, idx } = read(geo); const s = simplifyArrays(pos, idx, cell); return writeMesh(s.pos, s.idx); },
    flip(geo) { const { pos, idx } = read(geo); return writeMesh(pos, flipArrays(idx)); },
    check(target) { const geo = target?.getPositions ? target : merge(target); const { pos, idx } = read(geo); return checkArrays(pos, idx, undefined, undefined); },
    skin(object, opts = {}) {
      const { tol = 1e-3, angle = 40, subdivide: levels = 0 } = opts;
      let { pos, idx } = read(object?.getPositions ? object : merge(object));
      const w = weldArrays(pos, idx, tol);
      pos = w.pos; idx = w.idx;
      if (levels > 0) ({ pos, idx } = subdivideArrays(pos, idx, levels));
      const s = smoothCornerNormals(pos, idx, angle);
      return writeMesh(s.pos, null, s.normal);
    },
    hull(target) {
      const pts = target instanceof Float32Array ? target : read(target?.getPositions ? target : merge(target)).pos;
      const h = hullArrays(pts);
      if (!h) throw new Error("hull: the points are flat or a line, nothing to wrap");
      const s = smoothCornerNormals(h.pos, h.idx, 0);
      return writeMesh(s.pos, null, s.normal);
    },
    boolean(a, b, op = "union") {
      const A = read(a?.getPositions ? a : merge(a)), B = read(b?.getPositions ? b : merge(b));
      const r = csgArrays(A, B, op);
      const s = smoothCornerNormals(r.pos, r.idx, 40);
      return writeMesh(s.pos, null, s.normal);
    },
    isosurface(field, min, max, res = 32, iso = 0) { const r = isosurfaceArrays(field, min, max, res, iso); const s = smoothCornerNormals(r.pos, r.idx, 80); return writeMesh(s.pos, null, s.normal); },
    blobs(balls, opts = {}) {
      const { res = 48, margin = 1.5, angle = 80 } = opts;
      const box = blobBounds(balls, margin, res);
      const r = isosurfaceArrays(blobField(balls), box.min, box.max, box.res, 0);
      const s = smoothCornerNormals(r.pos, r.idx, angle);
      return writeMesh(s.pos, null, s.normal);
    },
    ik: fabrik,
    subsurf(geo, levels = 1, opts = {}) { const { pos, idx } = read(geo); const r = subdivideCC(pos, idx, levels, opts); const s = smoothCornerNormals(r.pos, r.idx, opts.creaseAngle ? Math.min(89, opts.creaseAngle) : 60); return writeMesh(s.pos, null, s.normal); },
    bevel(geo, opts = {}) { const { pos, idx } = read(geo); const r = bevelArrays(pos, idx, opts); const s = smoothCornerNormals(r.pos, r.idx, 40); return writeMesh(s.pos, null, s.normal); },
    unwrap(geo, opts = {}) { const { pos, idx } = read(geo); const r = unwrapArrays(pos, idx, opts); return writeMesh(r.pos, r.idx, normalsFor(r.pos, r.idx), r.uv); },
    remesh(geo, opts = {}) { const { pos, idx } = read(geo); const r = remeshArrays(pos, idx, opts); const s = smoothCornerNormals(r.pos, r.idx, 80); return writeMesh(s.pos, null, s.normal); },
    relax(geo, opts = {}) { const { pos, idx } = read(geo); const p = relaxArrays(pos, idx, opts); return writeMesh(p, idx, normalsFor(p, idx)); },
    heatWeights(geo, bones, opts = {}) { const { pos, idx } = read(geo); return heatWeightsArrays(pos, idx, bones, opts); },
    bakeAO(geo, size = 256, opts = {}) {
      const { pos, idx } = read(geo);
      const U: number[] = [];
      if (!geo?.getUvs || !geo.getUvs(0, U) || !U.length) throw new Error("bakeAO: the mesh has no uv — unwrap it first");
      return bakeAO(pos, idx, Float32Array.from(U), size, opts);
    },
    bakeCurvature(geo, size = 256, opts = {}) {
      const { pos, idx } = read(geo);
      const U: number[] = [];
      if (!geo?.getUvs || !geo.getUvs(0, U) || !U.length) throw new Error("bakeCurvature: the mesh has no uv — unwrap it first");
      return bakeCurvature(pos, idx, Float32Array.from(U), size, opts);
    },
    bakeNormalMap(low, high, size = 512, opts = {}) {
      const L = read(low), H = read(high?.getPositions ? high : merge(high));
      const U: number[] = [];
      if (!low?.getUvs || !low.getUvs(0, U) || !U.length) throw new Error("bakeNormalMap: the low-poly has no uv — unwrap it first");
      return bakeNormalMap({ pos: L.pos, idx: L.idx, uv: Float32Array.from(U) }, H, size, opts);
    },
    texture(baked) {
      const tex = new pc.Texture(device, { width: baked.width, height: baked.height, format: pc.PIXELFORMAT_RGBA8, mipmaps: true });
      const px = tex.lock();
      px.set(baked.data);
      tex.unlock();
      return tex;
    },
    noise: noise3,
    fbm,
    rng,
  };
  return ops;
}

// Column-major 4x4, as both engines store them.
export function mat4Mul(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}

export function mat4Invert(m: number[]): number[] | null {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det) return null;
  det = 1 / det;
  return [
    (a11 * b11 - a12 * b10 + a13 * b09) * det, (a02 * b10 - a01 * b11 - a03 * b09) * det, (a31 * b05 - a32 * b04 + a33 * b03) * det, (a22 * b04 - a21 * b05 - a23 * b03) * det,
    (a12 * b08 - a10 * b11 - a13 * b07) * det, (a00 * b11 - a02 * b08 + a03 * b07) * det, (a32 * b02 - a30 * b05 - a33 * b01) * det, (a20 * b05 - a22 * b02 + a23 * b01) * det,
    (a10 * b10 - a11 * b08 + a13 * b06) * det, (a01 * b08 - a00 * b10 - a03 * b06) * det, (a30 * b04 - a31 * b02 + a33 * b00) * det, (a21 * b02 - a20 * b04 - a23 * b00) * det,
    (a11 * b07 - a10 * b09 - a12 * b06) * det, (a00 * b09 - a01 * b07 + a02 * b06) * det, (a31 * b01 - a30 * b03 - a32 * b00) * det, (a20 * b03 - a21 * b01 + a22 * b00) * det,
  ];
}

// ------------------------------------------------------------------ the scene report
//
// `check()` says whether a MESH is sound. This says whether a SCENE is: what a reviewer would
// eyeball in the first five seconds, as numbers, so an agent that cannot look can still know.

export interface SceneReport {
  meshes: number;
  triangles: number;
  materials: number;
  lights: Record<string, number>;
  cameras: number;
  shadows: { casters: number; receivers: number; lightsCasting: number };
  bounds: { min: V3; max: V3; size: V3 } | null;
  /** Objects whose lowest point is below the floor by more than a hair. */
  belowFloor: string[];
  /** Objects floating clear of the floor when the scene otherwise stands on it. */
  floating: string[];
  /** Names used more than once. Every by-name edit on these lands on the first one only. */
  duplicates: string[];
  unnamed: number;
  /** Objects at least a thousand times longer than they are thick: almost always a mistake, and
   *  the ground plane, which is the one legitimate case and is named in the note. */
  paperThin: string[];
  notes: string[];
}

export function sceneReport(root: any): SceneReport {
  const r: SceneReport = {
    meshes: 0, triangles: 0, materials: 0, lights: {}, cameras: 0,
    shadows: { casters: 0, receivers: 0, lightsCasting: 0 },
    bounds: null, belowFloor: [], floating: [], duplicates: [], unnamed: 0, paperThin: [], notes: [],
  };
  if (!root?.traverse) return r;
  root.updateMatrixWorld?.(true);
  const mats = new Set<any>();
  const names = new Map<string, number>();
  const boxes: Array<{ name: string; min: V3; max: V3 }> = [];
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  root.traverse((o: any) => {
    if (o === root) return;
    if (o.name) names.set(o.name, (names.get(o.name) || 0) + 1); else r.unnamed++;
    if (o.isLight) {
      const t = String(o.type || "Light").replace(/Light$/, "").toLowerCase() || "light";
      r.lights[t] = (r.lights[t] || 0) + 1;
      if (o.castShadow) r.shadows.lightsCasting++;
      return;
    }
    if (o.isCamera) { r.cameras++; return; }
    if (!o.isMesh || !o.geometry?.attributes?.position) return;
    r.meshes++;
    const g = o.geometry;
    r.triangles += g.index ? g.index.count / 3 : g.attributes.position.count / 3;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) mats.add(m);
    if (o.castShadow) r.shadows.casters++;
    if (o.receiveShadow) r.shadows.receivers++;
    if (!g.boundingBox) g.computeBoundingBox?.();
    const bb = g.boundingBox;
    if (!bb) return;
    // The eight corners through the world matrix, without a Box3 (no engine here).
    const e = o.matrixWorld?.elements;
    if (!e) return;
    const mn: V3 = [Infinity, Infinity, Infinity], mx: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < 8; i++) {
      const x = i & 1 ? bb.max.x : bb.min.x, y = i & 2 ? bb.max.y : bb.min.y, z = i & 4 ? bb.max.z : bb.min.z;
      const wx = e[0] * x + e[4] * y + e[8] * z + e[12];
      const wy = e[1] * x + e[5] * y + e[9] * z + e[13];
      const wz = e[2] * x + e[6] * y + e[10] * z + e[14];
      mn[0] = Math.min(mn[0], wx); mn[1] = Math.min(mn[1], wy); mn[2] = Math.min(mn[2], wz);
      mx[0] = Math.max(mx[0], wx); mx[1] = Math.max(mx[1], wy); mx[2] = Math.max(mx[2], wz);
    }
    boxes.push({ name: o.name || "(unnamed mesh)", min: mn, max: mx });
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], mn[k]); hi[k] = Math.max(hi[k], mx[k]); }
  });
  r.materials = mats.size;
  r.triangles = Math.round(r.triangles);
  for (const [n, c] of names) if (c > 1) r.duplicates.push(n);
  if (boxes.length) {
    const size: V3 = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    r.bounds = { min: lo, max: hi, size };
    const extent = Math.max(size[0], size[1], size[2]) || 1;
    const hair = extent * 0.002;
    // Something stands on the floor when anything's lowest point is at it — not when the scene's
    // lowest point is, because one sunk crate would then hide every balloon.
    const standsOnFloor = boxes.some((b) => Math.abs(b.min[1]) <= hair);
    for (const b of boxes) {
      if (b.min[1] < -hair) r.belowFloor.push(b.name);
      else if (standsOnFloor && b.min[1] > extent * 0.05 && b.max[1] - b.min[1] < extent * 0.5) r.floating.push(b.name);
      const s = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]].sort((p, q) => q - p);
      if (s[0] > 0 && s[2] * 1000 < s[0]) r.paperThin.push(b.name);
    }
  }
  const n = r.notes;
  const lightCount = Object.values(r.lights).reduce((a, c) => a + c, 0);
  if (!lightCount) n.push("No lights. The scene is unlit unless the game adds its own.");
  if (!r.cameras) n.push("No camera. The game must supply one; the editor frames it for you.");
  if (r.shadows.lightsCasting && !r.shadows.receivers) n.push(r.shadows.lightsCasting + " light(s) cast shadows but no mesh receives them: set receiveShadow on the floor.");
  if (r.shadows.lightsCasting && !r.shadows.casters) n.push(r.shadows.lightsCasting + " light(s) cast shadows but no mesh casts one: set castShadow on the objects.");
  if (r.duplicates.length) n.push("Names used twice: " + r.duplicates.slice(0, 6).join(", ") + (r.duplicates.length > 6 ? "…" : "") + ". A by-name edit reaches only the first; name them apart.");
  if (r.unnamed > 0) n.push(r.unnamed + " object(s) have no name. They can be selected but an edit on them is keyed by position in the tree, which a code change moves.");
  if (r.belowFloor.length) n.push("Below the floor: " + r.belowFloor.slice(0, 6).join(", ") + ".");
  if (r.floating.length) n.push("Floating above the floor: " + r.floating.slice(0, 6).join(", ") + ". Meant to?");
  if (r.paperThin.length) n.push("Paper-thin: " + r.paperThin.slice(0, 6).join(", ") + ". Right for a ground plane, wrong for anything else.");
  if (r.bounds) {
    const s = r.bounds.size;
    const big = Math.max(s[0], s[1], s[2]);
    if (big > 500) n.push("The scene spans " + Math.round(big) + " units. If a unit is a metre, that is a town; a camera far plane and a shadow map both suffer.");
    if (big < 0.05) n.push("The scene spans " + big.toFixed(3) + " units. If a unit is a metre, it is a coin.");
  }
  if (!n.length) n.push("Nothing to flag: lit, framed, named, and standing on the floor.");
  return r;
}
