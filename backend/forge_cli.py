"""Run the forge from the command line, so it can be used before the backend restarts.

`/api/live/forge` does not exist on the running backend until it is restarted, and restarting it
while agents are working strands them. This calls the same code directly, so the loop — write,
look, change, look — is available now.

    python forge_cli.py <asset.js> [--views 3q,front] [--turntable 8]
                        [--passes silhouette,wireframe] [--label "..."]
                        [--variants '[{"scale":1},{"scale":2}]'] [--size 640x640]
                        [--ref reference.png] [--focus claw,sail]

<asset.js> is the body of an async function. These names are in scope:

    THREE   the three.js module the harness page loaded — the real one, not a copy
    add()   hand it whatever you built: a Mesh, a Group, an array, or a canvas/texture
    params  the current variant's parameters, {} when not sweeping
    root    the subject node; scene, camera, renderer are there too
    log()   a line that comes back in the answer

It prints FINDINGS first, then the sheet path. READ THE FINDINGS, then read the PNG.

--ref sets the target image. Pass it ONCE per project: it is remembered, and from then on every
sheet carries the reference as its first panel. Comparing a render against a picture you read
twenty tool calls ago is comparing against a memory, which is where proportions and colour drift.

--focus frames the camera on ONE named part instead of the whole subject. Every ordinary view
fits the entire asset, so a claw on a three-unit creature lands on about ten pixels and cannot be
judged at all. The findings name the parts that were too small to have been seen; feed those names
straight back in as --focus.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

HARNESS = str(Path(__file__).resolve().parent.parent / "data" / "ab" / "harness")


def main() -> int:
    ap = argparse.ArgumentParser(description="Render an asset you built in code.")
    ap.add_argument("file", help="a .js file: the body of an async function")
    ap.add_argument("--project", default=HARNESS, help="folder whose page loads the engine")
    ap.add_argument("--views", default="3q", help="comma list: 3q front back side top low hero")
    ap.add_argument("--turntable", type=int, default=0, help="N steps around, one framing")
    ap.add_argument("--passes", default="", help="comma list: silhouette wireframe normals")
    ap.add_argument("--variants", default="", help="JSON list of parameter objects")
    ap.add_argument("--ref", default="", help="the target image; remembered per project")
    ap.add_argument("--focus", default="", help="comma list of part or material names to frame on")
    ap.add_argument("--label", default="")
    ap.add_argument("--size", default="640x640")
    ap.add_argument("--ground", action="store_true")
    a = ap.parse_args()

    code = Path(a.file).read_text(encoding="utf-8")
    try:
        w, h = (int(x) for x in a.size.lower().split("x"))
    except Exception:
        w, h = 640, 640

    from asset_studio import live, review
    opened = live.open_(a.project, wait_ms=3000)
    if not opened.get("ok"):
        print("could not open the harness:", opened.get("error"))
        review.shutdown()
        return 1

    try:
        got = live.forge(
            a.project, code,
            views=[v for v in a.views.split(",") if v],
            width=w, height=h, label=a.label or Path(a.file).stem,
            ground=a.ground,
            turntable=a.turntable,
            passes=[p for p in a.passes.split(",") if p],
            variants=json.loads(a.variants) if a.variants else None,
            ref=a.ref,
            focus=[f for f in a.focus.split(",") if f.strip()],
        )
    finally:
        # ALWAYS, and this is not tidiness. This process starts its own headless Chrome and then
        # exits; without this the browser is orphaned and nothing ever comes back for it. Measured
        # after a session of runs: 44 browsers, 102 processes, 7.2 GB, on a machine with 31 GB —
        # which slows down every agent on the box, including the one that ran this.
        try:
            review.shutdown()
        except Exception:
            pass
    stats = got.get("stats") or {}
    # FIRST, before the picture. A finding is the thing the sheet cannot say for itself: which
    # parts were too small to have been judged, and what the asset is actually standing on.
    for f in (got.get("findings") or []):
        print("!", f)
    print(json.dumps({k: got.get(k) for k in ("ok", "engine", "views", "error", "hint")},
                     ensure_ascii=False))
    print("stats:", json.dumps({k: stats.get(k) for k in
                                ("triangles", "meshes", "materials", "material_names",
                                 "bbox_size", "framed", "log")}, ensure_ascii=False)[:600])
    if stats.get("stance"):
        print("stance:", json.dumps(stats["stance"], ensure_ascii=False)[:400])
    if stats.get("parts"):
        # `px` is ONE of them, not the box around all of them. That distinction is the whole
        # point: twelve claws span 101px together and each one is 12, and only the second number
        # answers "could I have seen this".
        print("parts   (px = the size of ONE, in the wide framing)")
        for pt in stats["parts"][:14]:
            px = pt.get("px")
            flag = "  <- too small to judge" if isinstance(px, (int, float)) and px < 24 else ""
            print("   %-18s x%-3s %7s tris  %4s px%s" % (
                str(pt.get("name"))[:18], pt.get("meshes"), pt.get("tris"),
                px if px is not None else "?", flag))
    if got.get("console"):
        print("console:", json.dumps(got["console"][:6], ensure_ascii=False)[:500])
    print("SHEET:", got.get("sheet") or "(none)")
    return 0 if got.get("ok") else 2


if __name__ == "__main__":
    raise SystemExit(main())
