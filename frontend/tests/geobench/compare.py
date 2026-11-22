"""Blender against the Studio engine, step by step, with numbers.

    python compare.py <blender.json> <engine.json>

For each step: triangles, time, open edges (0 = watertight where the input was), and the SHAPE: how far
the engine's surface is from Blender's (mean and 99th percentile, in millimetres on these 1 m / 23 cm
models), both ways, by sampling each surface and measuring to the other's nearest point. For the
unwrap: islands, stretch (1.0 is none), overlapping UV area and how much of the square is used.
"""
import json
import sys

import numpy as np
import trimesh

B = json.load(open(sys.argv[1], encoding="utf-8"))
E = json.load(open(sys.argv[2], encoding="utf-8"))


def mesh(d):
    v = np.asarray(d["pos"], np.float64).reshape(-1, 3)
    f = np.asarray(d["idx"], np.int64).reshape(-1, 3)
    return trimesh.Trimesh(v, f, process=False)


def open_edges(m):
    w = m.copy()
    w.merge_vertices(merge_tex=True, merge_norm=True, digits_vertex=5)
    e = np.sort(w.edges, axis=1)
    _, counts = np.unique(e, axis=0, return_counts=True)
    return int((counts != 2).sum())


def dist(a, b, n=40000, k=16):
    """Point on `a` to the surface of `b`: the k triangles of `b` with the nearest centres, then the
    exact closest point on each of them. (No rtree here, so no trimesh.proximity.)"""
    from scipy.spatial import cKDTree
    pts, _ = trimesh.sample.sample_surface(a, n, seed=1)
    # Big flat triangles (a cube's faces) have centres far from most of their own points: cut them
    # small first, so the nearest centres always include the nearest triangle. The surface is the same.
    sv, sf = trimesh.remesh.subdivide_to_size(b.vertices, b.faces, max_edge=0.01, max_iter=12)
    tri = sv[sf]
    k = min(k, len(tri))
    _, cand = cKDTree(tri.mean(axis=1)).query(pts, k=k)
    cand = cand.reshape(len(pts), k)
    rep = np.repeat(pts, k, axis=0)
    cp = trimesh.triangles.closest_point(tri[cand.reshape(-1)], rep)
    d = np.linalg.norm(cp - rep, axis=1).reshape(len(pts), k)
    return d.min(axis=1)


def shape(a, b):
    d = np.concatenate([dist(a, b), dist(b, a)]) * 1000.0
    return round(float(d.mean()), 2), round(float(np.percentile(d, 99)), 2)


def uv_stats(m, uv_corner):
    uv = np.asarray(uv_corner, np.float64).reshape(-1, 3, 2)
    p = m.vertices[m.faces]
    a3 = np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) / 2
    e1, e2 = uv[:, 1] - uv[:, 0], uv[:, 2] - uv[:, 0]
    a2 = np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]) / 2
    ok = (a3 > 1e-12) & (a2 > 1e-14)
    ratio = (a2[ok] / a3[ok])
    ratio = ratio / np.average(ratio, weights=a3[ok])
    stretch = float(np.average(np.maximum(ratio, 1 / ratio), weights=a3[ok]))
    # overlap and use of the square, on a 1024 grid
    R = 1024
    cover = np.zeros((R, R), np.int16)
    for t in uv[ok]:
        mn = np.clip(np.floor(t.min(0) * R).astype(int), 0, R - 1)
        mx = np.clip(np.ceil(t.max(0) * R).astype(int), 0, R - 1)
        xs, ys = np.meshgrid(np.arange(mn[0], mx[0] + 1), np.arange(mn[1], mx[1] + 1))
        c = (np.stack([xs, ys], -1) + 0.5) / R
        v0, v1, v2 = t
        d = (v1[1] - v2[1]) * (v0[0] - v2[0]) + (v2[0] - v1[0]) * (v0[1] - v2[1])
        if abs(d) < 1e-14:
            continue
        l1 = ((v1[1] - v2[1]) * (c[..., 0] - v2[0]) + (v2[0] - v1[0]) * (c[..., 1] - v2[1])) / d
        l2 = ((v2[1] - v0[1]) * (c[..., 0] - v2[0]) + (v0[0] - v2[0]) * (c[..., 1] - v2[1])) / d
        inside = (l1 >= 0) & (l2 >= 0) & (1 - l1 - l2 >= 0)
        cover[ys[inside], xs[inside]] += 1
    used = float((cover > 0).mean())
    overlap = float((cover > 1).sum() / max(1, (cover > 0).sum()))
    return {"stretch": round(stretch, 3), "used_of_square": round(used, 3), "overlap": round(overlap, 4)}


def engine_uv_corner(e):
    uv = np.asarray(e["uv"], np.float64).reshape(-1, 2)
    idx = np.asarray(e["idx"], np.int64)
    return uv[idx].reshape(-1).tolist()


rows = []
for name, b in B.items():
    e = E.get(name, {})
    if "error" in e:
        rows.append((name, "ENGINE ERROR: " + e["error"]))
        continue
    mb, me, mi = mesh(b["blender"]), mesh(e), mesh(b["input"])
    r = {
        "triangles B/E": f'{len(mb.faces)}/{len(me.faces)}',
        "ms B/E": f'{b["blender_s"] * 1000:.1f}/{e["s"] * 1000:.1f}',
        "open edges in/B/E": f"{open_edges(mi)}/{open_edges(mb)}/{open_edges(me)}",
        "shape gap to Blender mm (mean, 99%)": shape(me, mb),
    }
    if name in ("decimate", "remesh"):
        r["error to input mm B / E"] = f"{shape(mb, mi)} / {shape(me, mi)}"
    if name == "unwrap":
        r["uv Blender"] = uv_stats(mb, b["blender"]["uv_corner"])
        r["uv engine"] = uv_stats(me, engine_uv_corner(e))
    rows.append((name, r))

for name, r in rows:
    print("\n== " + name)
    if isinstance(r, str):
        print("  " + r)
        continue
    for k, v in r.items():
        print(f"  {k:40} {v}")
