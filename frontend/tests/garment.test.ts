// A skirt that hangs like cloth, checked against the two dresses that started it.
//
// The Blender and forge versions of one lolita dress were built the same way, and the forge
// skirt read as a ball. Measured: its flare stopped early (a dome) and its section was a circle.
// garment.ts makes the Blender shape the default; these checks hold it there.
//
// Run: npm run test:garment

import { flareShare, skirtArrays, skirtRadius, skirtShape, type SkirtOptions } from "../src/components/engine/edit/garment";

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, extra = "") {
  if (cond) pass++;
  else fails.push(name + (extra ? " :: " + extra : ""));
}

// The Blender dress, in this file's terms: waist hull about 0.11 at the sides, band at 0.745.
const BLENDER: SkirtOptions = { waistY: 0.998, bandY: 0.722, waist: [0.11, 0.095], flare: 0.188, gathers: { small: 0, big: 0 } };
const FLARE: Array<[number, number]> = [[0.988, 0.009], [0.961, 0.045], [0.924, 0.083], [0.872, 0.123], [0.812, 0.157], [0.756, 0.180]];

// ---- the profile follows Blender's -----------------------------------------------------------
for (const [y, f] of FLARE) {
  const got = skirtRadius(BLENDER, 0, y, false) - 0.11 - 0.012;
  ok(`flare at y=${y} within 1.5 cm of Blender's (${f})`, Math.abs(got - f) < 0.015, got.toFixed(3));
}
ok("flare share is 0 at the waist and 1 at the band",
   Math.abs(flareShare(BLENDER, 0.998)) < 1e-9 && Math.abs(flareShare(BLENDER, 0.722) - 1) < 1e-9);

// ---- bell, not dome -----------------------------------------------------------------------------
const bell = skirtShape(BLENDER);
ok("the default is a bell, not a dome", !bell.dome, JSON.stringify(bell));
ok("it still widens near the band", bell.slopeBand > 0.3, bell.slopeBand.toFixed(2));
const dome = skirtShape({ ...BLENDER, bell: 3.4 });
ok("a profile that stops widening early is called a dome", dome.dome, JSON.stringify(dome));
ok("an ellipse: shallower front to back than side to side", bell.bandDepth < bell.bandWidth * 0.95,
   `${bell.bandDepth.toFixed(3)} vs ${bell.bandWidth.toFixed(3)}`);
const round = skirtShape({ ...BLENDER, waist: 0.11, depth: 1 });
ok("depth 1 and a round waist give a round skirt", Math.abs(round.bandDepth - round.bandWidth) < 1e-6);

// ---- the geometry ---------------------------------------------------------------------------
const opts: SkirtOptions = {
  ...BLENDER, gathers: undefined, center: [0, -0.046], bandCenter: [0, -0.03],
  tiers: [
    { top: 0.753 - 0.023, bottom: 0.648 - 0.023 },
    { top: 0.678 - 0.023, bottom: 0.578 - 0.023 },
    { top: 0.607 - 0.023, bottom: 0.505 - 0.023 },
  ],
};
const a = skirtArrays(opts);
ok("three tiers, three lace hems", a.tiers.length === 3 && a.lace.length === 3);
ok("indices in range", [a.body, ...a.tiers, ...a.lace].every((p) => p.idx.every((i) => i < p.pos.length / 3)));

// every triangle's normal points away from the axis
function outward(p: { pos: Float32Array; idx: Uint32Array }, cx: number, cz: number): number {
  let good = 0;
  for (let t = 0; t < p.idx.length; t += 3) {
    const [i, j, k] = [p.idx[t] * 3, p.idx[t + 1] * 3, p.idx[t + 2] * 3];
    const ux = p.pos[j] - p.pos[i], uy = p.pos[j + 1] - p.pos[i + 1], uz = p.pos[j + 2] - p.pos[i + 2];
    const vx = p.pos[k] - p.pos[i], vy = p.pos[k + 1] - p.pos[i + 1], vz = p.pos[k + 2] - p.pos[i + 2];
    const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
    const rx = p.pos[i] - cx, rz = p.pos[i + 2] - cz;
    if (nx * rx + nz * rz > 0) good++;
  }
  return good / (p.idx.length / 3);
}
ok("the skirt faces out", outward(a.body, 0, -0.04) > 0.97, outward(a.body, 0, -0.04).toFixed(3));
ok("every tier faces out", a.tiers.every((t) => outward(t, 0, -0.03) > 0.97));

// tiers stack outward: each hem wider than the one above, each top tucked under the hem above
const ringR = (p: { pos: Float32Array }, row: number, n: number) => {
  let s = 0;
  for (let i = 0; i < n; i++) { const b = (row * n + i) * 3; s += Math.hypot(p.pos[b], p.pos[b + 2] + 0.03); }
  return s / n;
};
const NT = 150, last = 5;
const hems = a.tiers.map((t) => ringR(t, last, NT));
const tops = a.tiers.map((t) => ringR(t, 0, NT));
ok("each hem flares wider than the one above", hems[1] > hems[0] && hems[2] > hems[1], hems.map((x) => x.toFixed(3)).join(" "));
ok("each tier's top is tucked under the hem above", tops[1] < hems[0] && tops[2] < hems[1]);
ok("the first tier starts at the skirt, not inside it", tops[0] > skirtRadius(opts, 0, opts.bandY, false) * 0.9);

// ---- the body is kept out --------------------------------------------------------------------
const kept = skirtArrays({ ...BLENDER, minR: () => 0.4 });
let least = 1e9;
for (let i = 0; i < kept.body.pos.length; i += 3) least = Math.min(least, Math.hypot(kept.body.pos[i], kept.body.pos[i + 2]));
ok("minR keeps the cloth out", least >= 0.4 - 1e-6, least.toFixed(4));
let threw = false;
try { skirtArrays({ ...BLENDER, waistY: 0.5, bandY: 0.9 }); } catch { threw = true; }
ok("a waist below the band is refused", threw);

// ---- the details: lace band, small bows, back bow -----------------------------------------------
// The first demo of this tool dropped them, and the dress lost the bows and the white band that
// both real dresses had.
const plain = skirtArrays(opts);
ok("no details unless asked", plain.band === null && plain.bows === null && plain.backBow === null);
const full = skirtArrays({ ...opts, band: true, bows: true, backBow: true });
ok("band, bows and back bow are made", !!full.band && !!full.bows && !!full.backBow);
const radial = (p: { pos: Float32Array }, i: number, o2: SkirtOptions) => {
  const x = p.pos[i], y = p.pos[i + 1], z = p.pos[i + 2];
  const th = Math.atan2(z - (-0.03), x);
  return Math.hypot(x, z + 0.03) - skirtRadius(o2, th, Math.max(Math.min(y, o2.waistY), o2.bandY), false);
};
let bandIn = 0;
for (let i = 0; i < full.band!.pos.length; i += 3) if (radial(full.band!, i, opts) < 0.004) bandIn++;
ok("the band stands out of the skirt", bandIn === 0, String(bandIn));
let bowIn = 0;
for (let i = 0; i < full.bows!.pos.length; i += 3) if (radial(full.bows!, i, opts) < 0) bowIn++;
ok("no bow is buried in the skirt", bowIn / (full.bows!.pos.length / 3) < 0.03, (bowIn / (full.bows!.pos.length / 3)).toFixed(3));
const one = skirtArrays({ ...opts, bows: { count: 1 } }).bows!.pos.length;
ok("six bows by default", full.bows!.pos.length === 6 * one);
let back = 0, n3 = full.backBow!.pos.length / 3;
for (let i = 2; i < full.backBow!.pos.length; i += 3) if (full.backBow!.pos[i] < -0.1) back++;
ok("the back bow is at the back", back / n3 > 0.95, (back / n3).toFixed(2));

console.log(`${pass} checks passed${fails.length ? `, ${fails.length} FAILED:\n  ` + fails.join("\n  ") : ""}`);
if (fails.length) process.exit(1);
