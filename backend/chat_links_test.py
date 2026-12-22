"""Chat links to files: web escapes, the right project, and the same picture before and after a click.
Run: .venv/Scripts/python.exe chat_links_test.py"""
import os, sys, tempfile, time
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="chat-links-")).resolve()
os.environ["ASSET_STUDIO_DATA"] = str(TMP / "data")
os.environ["ASSET_STUDIO_SECONDARY"] = "1"
(TMP / "data").mkdir()
from PIL import Image
from asset_studio import workspace as ws
from asset_studio.routers import workspace as r
from asset_studio.config import DATA_DIR

assert str(DATA_DIR).startswith(str(TMP)), DATA_DIR
bad = n = 0


def ok(name, cond, extra=""):
    global bad, n
    n += 1
    bad += not cond
    print(("  PASS  " if cond else "  FAIL  ") + name, extra if not cond else "")


A, B = TMP / "doom 2", TMP / "resume"
(A / "film").mkdir(parents=True); B.mkdir()
ws._browse_roots = lambda *a, **k: [A, B]
film = A / "film" / "Doom - Full Edition - 4K.mp4"; film.write_bytes(b"x")
(A / "film" / "really%20so.glb").write_bytes(b"x")


def png(p, colour):
    Image.new("RGB", (900, 600), colour).save(p)
    return p.stat().st_mtime


def find(path, root=A):
    try:
        return ws._locate_for_view(path, str(root))
    except FileNotFoundError:
        return None


ok("%20 in a link", find("./film/Doom%20-%20Full%20Edition%20-%204K.mp4") == film)
ok("%20 in a bare name", find("Doom%20-%20Full%20Edition%20-%204K.mp4") == film)
ok("spaces", find("./film/Doom - Full Edition - 4K.mp4") == film)
ok("a file really named with %20", find("film/really%20so.glb") == A / "film" / "really%20so.glb")
ok("the exact check reads %20", r._exact(str(A) + "/film/Doom%20-%20Full%20Edition%20-%204K.mp4") == str(film))
png(B / "preview.png", "red")
ok("a bare name never comes from another project", find("preview.png") is None, find("preview.png"))
ok("its own project still has it", find("preview.png", B) == B / "preview.png")
ok("a path that names the other project's folder still works",
   ((B / "src").mkdir(), (B / "src" / "a.ts").write_text("x"), find("src/a.ts"))[2] == B / "src" / "a.ts")

# one name, three renders
shot = A / "shot.png"


def colour(at):
    p = r._picture("shot.png", str(A), at)[1]
    with Image.open(p) as im:
        return im.convert("RGB").getpixel((5, 5))


RED, GREEN, BLUE = (255, 0, 0), (0, 255, 0), (0, 0, 255)
now = time.time()
png(shot, RED); os.utime(shot, (now - 100, now - 100))
ok("the first message shows the first render", colour(now - 95) == RED)
png(shot, GREEN); os.utime(shot, (now - 50, now - 50))
ok("written over: the first message still shows the first render", colour(now - 95) == RED)
ok("the second message shows the second", colour(now - 45) == GREEN)
png(shot, BLUE); os.utime(shot, (now, now))
ok("after a third render both old messages are unchanged", (colour(now - 95), colour(now - 45)) == (RED, GREEN))
ok("the newest message and no time give the newest", (colour(now + 1), colour(0)) == (BLUE, BLUE))
ok("the viewer knows that it is an older one", r.picture_info("shot.png", str(A), now - 95)["older"] is True
   and r.picture_info("shot.png", str(A), now + 1)["older"] is False)
shot2 = str(shot); shot.unlink()
ok("a deleted picture still shows in its message", r._picture(shot2, str(A), now - 95)[1].exists())
late = A / "late.png"; png(late, RED); os.utime(late, (now - 10, now - 10))
first = r._picture("late.png", str(A), now - 60)[1].read_bytes()
png(late, BLUE)
ok("a render newer than its message: preview and click agree", r._picture("late.png", str(A), now - 60)[1].read_bytes() == first)
r._SHOTS_CAP = 0; r._shots_pruned = 0; r._prune_shots()
ok("old copies are removed at the limit", not [f for f in (DATA_DIR / "cache" / "shots").glob("*/*")])
import shutil; shutil.rmtree(TMP, ignore_errors=True)
print(f"\n  {n - bad} passed, {bad} failed"); sys.exit(bool(bad))
