"""Video Loop: build -> fresh critics -> fix -> critics again, until every shot passes. Unbreakable.

The job it was built for: a film studio runs every shot through a design loop (build, then fresh
critic agents judge it). The loop kept being skipped: shots no critic had seen reached the
director, and "final fixes" started from old versions instead of the last approved one.

Why reminders failed and this does not: a skill or a CLAUDE.md rule ASKS the model to run the
loop. Here the order is code, and three locks make skipping impossible:

  1. THE RUNNER decides the order (build -> critics -> gate), never the model.
  2. THE STOP HOOK (.claude/hooks/loop_guard.py) refuses to let the director's agent end its
     turn while a job has a shot without a pass - so nothing reaches the director early.
  3. THE ONE DOOR: approved/ and deliver/ are written only by promote(), and only for a file
     set whose hash has a recorded critic pass. The PreToolUse hook refuses any agent write
     there. One byte changed after a pass and the hash no longer matches.

And "every new version starts from the last approved one": each version records its parent
hash; a version whose lineage does not reach the director's last approval is refused.

The critics are made to LOOK: every frame is listed and each must be reported on (a pass with
a frame missing is a fail), and a trap frame with a known defect is mixed in under a neutral
name. A critic that passes the trap is discarded and a fresh one runs instead.

This file is self-contained (standard library, Pillow optional) so it can be copied into a
film folder as .loop/loop.py and run by the director's own Claude Code:
    python .loop/loop.py status | run | approve <shot> | install
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

MEDIA = {".mp4", ".mov", ".webm", ".mkv", ".png", ".jpg", ".jpeg", ".webp"}
VIDEO = {".mp4", ".mov", ".webm", ".mkv"}
FRAMES_PER_SHOT = 6
_NF = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# Every critic and builder process a loop started, so stop_all() can end them by their own PIDs
# at once. A stop flag alone waits for the running critic (up to 10 minutes) or builder (30).
_PROCS: set = set()
_PROCS_LOCK = threading.Lock()


def _kill_tree(p) -> None:
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], capture_output=True, creationflags=_NF)
        else:
            p.kill()
    except Exception:                                              # noqa: BLE001
        pass


_HALT = threading.Event()   # set by stop_all(): no new critic or builder process starts


def _run(args, timeout=None, **kw):
    """subprocess.run(capture_output=True), but the process is registered while it runs."""
    if _HALT.is_set():
        raise RuntimeError("the Video Loop was stopped")
    p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kw)
    with _PROCS_LOCK:
        _PROCS.add(p)
    try:
        try:
            out, err = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            _kill_tree(p)
            p.communicate()
            raise
    finally:
        with _PROCS_LOCK:
            _PROCS.discard(p)
    return subprocess.CompletedProcess(args, p.returncode, out, err)

DEFAULT_CONFIG = {
    "name": "",
    "critic_model": "claude-sonnet-5-5",
    "max_rounds": 0,      # 0: no limit, loop until every critic passes
    "frames_per_shot": FRAMES_PER_SHOT,
    # A command run for a fix: {shot} {src} {dst} {notes} are filled in. Empty: no automatic fix,
    # the shot waits for a person (it is still never shown before it passes).
    "build_cmd": "",
    "critics": [
        {"id": "anatomy", "title": "Anatomy critic", "votes": 2,
         "check": "Count, for EVERY person or character in the frame: heads, arms, hands, legs. "
                  "Anything other than one head, two arms, two hands and two legs is a defect "
                  "(an extra hand, a third arm, a missing leg). Also look for joints that bend the "
                  "wrong way, twisted or broken bodies, merged or melted limbs."},
        {"id": "brief", "title": "Brief critic",
         "check": "Compare each frame with the shot brief below. Check ONLY what the brief states: the "
                  "subject and how many there are, their colours, the setting, and the direction of "
                  "movement. A frame fails only if it CONTRADICTS the brief (wrong colour, wrong or extra "
                  "subject, wrong setting, wrong direction). Do not judge the art style, the level of "
                  "detail, how dynamic a pose looks, or any text label in the frame."},
    ],
    "shots": {},          # shot id -> {"brief": "..."}
}


# ---------------------------------------------------------------------------- small helpers

def _now() -> str:
    return _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _read(p: Path, default):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default


def _write(p: Path, data) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1), encoding="utf-8")
    os.replace(tmp, p)


class Film:
    """One film folder: shots/<shot>/vNNN/, approved/, deliver/, .loop/."""

    def __init__(self, root: str | Path):
        self.root = Path(root).resolve()
        self.loop = self.root / ".loop"
        self.cfg_path = self.root / "loop.json"
        self.state_path = self.loop / "state.json"
        self.job_path = self.loop / "job.json"
        self.log_path = self.loop / "log.jsonl"

    # config / state ----------------------------------------------------------------------
    def config(self) -> dict:
        c = dict(DEFAULT_CONFIG)
        c.update(_read(self.cfg_path, {}))
        return c

    def state(self) -> dict:
        s = _read(self.state_path, {})
        s.setdefault("shots", {})
        return s

    def save_state(self, s: dict) -> None:
        _write(self.state_path, s)

    def log(self, kind: str, **kw) -> None:
        self.loop.mkdir(parents=True, exist_ok=True)
        row = {"at": _now(), "kind": kind, **kw}
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(row) + "\n")

    def events(self, n: int = 200) -> list:
        try:
            lines = self.log_path.read_text(encoding="utf-8").splitlines()[-n:]
        except OSError:
            return []
        out = []
        for ln in lines:
            try:
                out.append(json.loads(ln))
            except ValueError:
                continue
        return out

    # shots and versions -----------------------------------------------------------------
    def shot_ids(self) -> list:
        d = self.root / "shots"
        ids = sorted(x.name for x in d.iterdir() if x.is_dir()) if d.exists() else []
        return ids

    def versions(self, shot: str) -> list:
        d = self.root / "shots" / shot
        return sorted(x.name for x in d.iterdir() if x.is_dir() and re.fullmatch(r"v\d{3}", x.name)) if d.exists() else []

    def vdir(self, shot: str, ver: str) -> Path:
        return self.root / "shots" / shot / ver

    def media(self, folder: Path) -> list:
        return sorted(p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in MEDIA) if folder.exists() else []

    def vhash(self, shot: str, ver: str) -> str:
        """The identity of a version: SHA-256 over its media files (name + bytes)."""
        h = hashlib.sha256()
        for p in self.media(self.vdir(shot, ver)):
            h.update(p.name.encode())
            with open(p, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
        return h.hexdigest()

    def meta(self, shot: str, ver: str) -> dict:
        return _read(self.vdir(shot, ver) / "version.json", {})


# ------------------------------------------------------------------------------- frames

def ffmpeg() -> str:
    return shutil.which("ffmpeg") or ""


def extract_frames(film: Film, shot: str, ver: str, n: int) -> list:
    """Frames of one version as PNG files, evenly spread. Images are used as they are."""
    out_dir = film.loop / "frames" / shot / ver
    if out_dir.exists():
        have = sorted(out_dir.glob("f*.png"))
        if have:
            return have
    out_dir.mkdir(parents=True, exist_ok=True)
    frames: list = []
    for m in film.media(film.vdir(shot, ver)):
        if m.suffix.lower() in VIDEO:
            ff = ffmpeg()
            if not ff:
                raise RuntimeError("ffmpeg is needed to read video frames")
            dur = 0.0
            try:
                pr = subprocess.run([ff.replace("ffmpeg", "ffprobe"), "-v", "error", "-show_entries", "format=duration",
                                     "-of", "csv=p=0", str(m)], capture_output=True, text=True, timeout=30, creationflags=_NF)
                dur = float((pr.stdout or "0").strip() or 0)
            except Exception:
                dur = 0.0
            for i in range(n):
                t = (dur * (i + 0.5) / n) if dur else i * 0.5
                dst = out_dir / f"f{len(frames) + 1:02d}.png"
                subprocess.run([ff, "-y", "-v", "error", "-ss", f"{t:.3f}", "-i", str(m), "-frames:v", "1", str(dst)],
                               capture_output=True, timeout=60, creationflags=_NF)
                if dst.exists():
                    frames.append(dst)
        else:
            dst = out_dir / f"f{len(frames) + 1:02d}{'.png' if m.suffix.lower() == '.png' else m.suffix.lower()}"
            shutil.copyfile(m, dst)
            frames.append(dst)
    return frames


def contact_sheet(frames: list, dst: Path, cols: int = 3, w: int = 360) -> str:
    try:
        from PIL import Image
    except ImportError:
        return ""
    ims = []
    for f in frames:
        try:
            im = Image.open(f).convert("RGB")
            im = im.resize((w, int(im.height * w / im.width)))
            ims.append(im)
        except Exception:
            continue
    if not ims:
        return ""
    h = max(i.height for i in ims)
    rows = (len(ims) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * w + (cols + 1) * 6, rows * h + (rows + 1) * 6), (14, 16, 22))
    for k, im in enumerate(ims):
        sheet.paste(im, (6 + (k % cols) * (w + 6), 6 + (k // cols) * (h + 6)))
    dst.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(dst)
    return str(dst)


# ------------------------------------------------------------------------------- critics

def find_claude() -> str:
    return shutil.which("claude") or str(Path.home() / ".local" / "bin" / ("claude.exe" if os.name == "nt" else "claude"))


def _critic_prompt(critic: dict, brief: str, names: list) -> str:
    listing = "\n".join(f"- {n}" for n in names)
    return (
        f"You are the {critic['title']} for a film. You are strict: a client will reject any defect.\n\n"
        f"WHAT TO CHECK: {critic['check']}\n\n"
        f"SHOT BRIEF: {brief or '(none given)'}\n\n"
        "Open EVERY image below with the Read tool and look at it closely. Do not guess from a file "
        "name. Report on every frame, one entry per file, including the ones that are fine.\n"
        f"{listing}\n\n"
        "Answer with ONLY this JSON, nothing before or after it:\n"
        '{"frames": [{"file": "<name>", "ok": true|false, "note": "<what you saw: counts, the defect and where>"}],'
        ' "pass": true|false}\n'
        "pass is true only if every frame is ok."
    )


def _parse_json(text: str) -> dict:
    m = re.search(r"\{.*\}", text or "", re.S)
    if not m:
        return {}
    try:
        return json.loads(m.group(0))
    except ValueError:
        return {}


def run_critic(film: Film, critic: dict, brief: str, frames: list, traps: list, model: str) -> dict:
    """One fresh critic over all frames plus EVERY hidden trap. Valid only if it reports on every
    frame and fails every trap: a critic that misses any defect type it is shown is not trusted."""
    work = film.loop / "review" / f"{critic['id']}-{int(time.time() * 1000)}"
    work.mkdir(parents=True, exist_ok=True)
    names, truth = [], {}
    items = [(f, False) for f in frames]
    for trap in traps or []:
        items.insert(random.randrange(len(items) + 1), (trap, True))
    for k, (src, is_trap) in enumerate(items, 1):
        dst = work / f"frame{k:02d}{src.suffix.lower()}"          # neutral names: a trap looks like any frame
        shutil.copyfile(src, dst)
        names.append(str(dst))
        truth[dst.name] = is_trap
    prompt = _critic_prompt(critic, brief, names)
    env = {**os.environ, "LOOP_ROLE": "critic"}
    t0 = time.time()
    try:
        # --no-session-persistence: a critic is one look, never resumed. Saved, each run became a
        # transcript folder of its own, and the Studio listed every one as a workspace.
        r = _run([find_claude(), "-p", prompt, "--output-format", "json", "--model", model, "--no-session-persistence",
                  "--allowedTools", "Read", "--disallowedTools", "Write,Edit,Bash,PowerShell,WebFetch,WebSearch"],
                 cwd=str(work), text=True, encoding="utf-8", errors="replace",
                 timeout=600, env=env, creationflags=_NF)
        outer = _parse_json(r.stdout) if r.stdout else {}
        verdict = _parse_json(outer.get("result", "")) if outer else {}
    except Exception as e:                                         # noqa: BLE001
        return {"critic": critic["id"], "valid": False, "pass": False, "why": f"critic did not run: {e}"[:200]}
    reported = {Path(str(fr.get("file", ""))).name: fr for fr in (verdict.get("frames") or []) if isinstance(fr, dict)}
    missing = [n for n in truth if n not in reported]
    trap_names = [n for n, t in truth.items() if t]
    trap_caught = all(reported.get(n, {}).get("ok") is False for n in trap_names)
    real = [reported[n] for n, t in truth.items() if not t and n in reported]
    issues = [{"frame": Path(str(fr.get("file"))).name, "note": fr.get("note", "")} for fr in real if fr.get("ok") is False]
    valid = bool(verdict) and not missing and trap_caught
    why = ("no readable answer" if not verdict else
           f"did not report on {len(missing)} frame(s)" if missing else
           "passed a hidden trap frame: it did not really look" if not trap_caught else "")
    return {"critic": critic["id"], "valid": valid, "pass": valid and not issues, "issues": issues,
            "why": why, "seconds": round(time.time() - t0, 1), "frames": len(frames), "trap": bool(trap_names)}


# -------------------------------------------------------------------------------- gate

def lineage_ok(film: Film, shot: str, ver: str) -> tuple[bool, str]:
    """Does this version descend from the director's last approved version of the shot?"""
    st = film.state()["shots"].get(shot, {})
    appr = (st.get("approved") or {}).get("hash", "")
    if not appr:
        return True, ""                                           # nothing approved yet: any start is fine
    seen, cur, hops = set(), ver, 0
    while cur and hops < 50:
        h = film.vhash(shot, cur)
        if h == appr:
            return True, ""
        parent = film.meta(shot, cur).get("parent", "")
        if not parent or parent in seen:
            break
        seen.add(cur)
        cur, hops = parent, hops + 1
    return False, f"{ver} does not start from the last approved version ({(st.get('approved') or {}).get('version', '?')})"


def promote(film: Film, shot: str, ver: str, where: str) -> str:
    """The ONE door into deliver/ or approved/: only a version whose hash has a critic pass."""
    st = film.state()
    rec = st["shots"].get(shot, {})
    h = film.vhash(shot, ver)
    if rec.get("passed", {}).get("hash") != h:
        raise PermissionError(f"{shot} {ver}: no critic pass for these exact files")
    dst = film.root / where / shot
    if dst.exists():
        shutil.rmtree(dst)
    dst.mkdir(parents=True)
    for m in film.media(film.vdir(shot, ver)):
        shutil.copy2(m, dst / m.name)
    (dst / "PASSED.json").write_text(json.dumps({"shot": shot, "version": ver, "hash": h, "at": _now(),
                                                  "critics": rec.get("passed", {}).get("critics", [])}, indent=1), encoding="utf-8")
    return str(dst)


# ------------------------------------------------------------------------------ the loop

_RUNS: dict = {}          # film root -> {"thread", "stop"}


def _next_version(film: Film, shot: str) -> str:
    vs = film.versions(shot)
    return f"v{(int(vs[-1][1:]) + 1) if vs else 1:03d}"


def _build(film: Film, cfg: dict, shot: str, src: str, notes: list) -> str:
    """One fix round: the configured builder makes a new version from `src` with the notes."""
    cmd = (cfg.get("build_cmd") or "").strip()
    if not cmd:
        return ""
    dst = _next_version(film, shot)
    dpath = film.vdir(shot, dst)
    dpath.mkdir(parents=True)
    nf = film.loop / "notes" / f"{shot}-{dst}.json"
    _write(nf, notes)
    full = cmd.format(shot=shot, src=str(film.vdir(shot, src)), dst=str(dpath), notes=str(nf), root=str(film.root))
    try:
        r = _run(full, shell=True, cwd=str(film.root), text=True, timeout=1800,
                 env={**os.environ, "LOOP_ROLE": "builder"}, creationflags=_NF)
    except subprocess.TimeoutExpired:
        r = subprocess.CompletedProcess(full, 1, "", "the builder ran longer than 30 minutes")
    except RuntimeError as e:                                      # stop_all(): the loop was stopped
        r = subprocess.CompletedProcess(full, 1, "", str(e))
    if r.returncode != 0 or not film.media(dpath):
        shutil.rmtree(dpath, ignore_errors=True)
        film.log("build_failed", shot=shot, src=src, error=(r.stderr or r.stdout or "")[-300:])
        return ""
    _write(dpath / "version.json", {"parent": src, "made": _now(), "from_notes": [n.get("note", "") for n in notes][:20]})
    return dst


def _traps(film: Film) -> list:
    """Every trap frame (one per defect type the critics must catch)."""
    return sorted((film.loop / "traps").glob("*.png")) + sorted((film.loop / "traps").glob("*.jpg"))


def _brief(cfg: dict, shot: str) -> str:
    """The shot brief the critics check, with every change the client asked for after delivery."""
    sh = (cfg.get("shots") or {}).get(shot, {})
    brief = sh.get("brief", "")
    asks = sh.get("client_notes") or []
    if asks:
        brief += " CLIENT CHANGES (these override the brief above): " + " | ".join(asks)
    return brief


def send_back(root: str, shot: str, note: str) -> dict:
    """The client is not happy with a delivered shot: his note joins the brief (so the critics check
    it too), the builder makes a new version from his last approved - else the passed - version,
    and the loop runs that shot again until every critic passes."""
    film = Film(root)
    note = (note or "").strip()
    if not note:
        return {"ok": False, "error": "write what should change"}
    if running(root):
        return {"ok": False, "error": "the loop is running; send it back when it has finished"}
    rec = film.state()["shots"].get(shot, {})
    base = (rec.get("approved") or rec.get("passed") or {}).get("version")
    if not base:
        return {"ok": False, "error": "only a delivered shot can be sent back"}
    raw = _read(film.cfg_path, {})
    raw.setdefault("shots", {}).setdefault(shot, {}).setdefault("client_notes", []).append(note)
    _write(film.cfg_path, raw)
    film.log("sent_back", shot=shot, version=base, note=note)
    new = _build(film, film.config(), shot, base, [{"frame": "", "note": "CLIENT: " + note}])
    if not new:
        return {"ok": False, "error": "the builder could not make a new version"}
    film.log("built", shot=shot, src=base, dst=new)
    st = film.state()
    st["shots"].setdefault(shot, {}).update(status="waiting", version=new)
    film.save_state(st)
    return start(root, [shot])


def _live(film: Film, **kw) -> None:
    """What every agent is doing RIGHT NOW (.loop/live.json), for the Agents panel: the loop itself,
    each critic slot of the current round, and the builder. Overwritten as the loop moves."""
    cur = _read(film.loop / "live.json", {})
    cur.update(kw)
    cur["at"] = _now()
    _write(film.loop / "live.json", cur)


def _slot(film: Film, key: str, **kw) -> None:
    cur = _read(film.loop / "live.json", {})
    for c in cur.get("critics") or []:
        if c.get("key") == key:
            c.update(kw)
    cur["at"] = _now()
    _write(film.loop / "live.json", cur)


def run_job(film: Film, shots: list | None = None, stop: threading.Event | None = None) -> dict:
    """Run every given shot through the loop until it passes, cannot be fixed, or rounds run out.
    The job file holds the Stop hook shut until this returns."""
    cfg = film.config()
    shots = shots or film.shot_ids()
    _write(film.job_path, {"active": True, "shots": shots, "started": _now()})
    film.log("job_start", shots=shots)
    _live(film, phase="starting", shot="", version="", round=0, critics=[], builder="idle", total=len(shots))
    try:
        for shot in shots:
            if stop is not None and stop.is_set():
                break
            st = film.state()
            rec = st["shots"].setdefault(shot, {})
            vs = film.versions(shot)
            if not vs:
                rec["status"] = "no version"
                film.save_state(st)
                continue
            ver = vs[-1]
            brief = _brief(cfg, shot)
            # NO WAITING FOR A PERSON (2026-11-23, the owner's rule): build -> critics -> fix repeats
            # until every critic passes. max_rounds 0 means no limit; a number is only a safety cap
            # for paid generators, and reaching it stops the shot, it does not pass it.
            cap = int(cfg.get("max_rounds", 0) or 0)
            last_notes: list = []
            build_errors = 0
            rnd = 0
            while True:
                rnd += 1
                if stop is not None and stop.is_set():
                    break
                st = film.state(); rec = st["shots"].setdefault(shot, {})
                if cap and rnd > cap:
                    rec.update(status="stopped", why=f"the safety limit of {cap} rounds was reached")
                    film.save_state(st)
                    film.log("limit", shot=shot, version=ver, rounds=cap)
                    break
                ok, why = lineage_ok(film, shot, ver)
                if not ok:
                    rec.update(status="refused", version=ver, why=why)
                    film.save_state(st)
                    film.log("refused", shot=shot, version=ver, why=why)
                    break
                h = film.vhash(shot, ver)
                if rec.get("passed", {}).get("hash") == h:
                    rec["status"] = "passed"
                    film.save_state(st)
                    break
                # A FAILURE STICKS TO THE FILE: a version a valid critic failed is never reviewed
                # again (a pass by luck is not a pass). It goes straight back to the builder, told
                # that its last attempt changed nothing.
                failed = rec.setdefault("failed_hashes", [])
                if h in failed:
                    notes = (last_notes or [{"frame": "", "note": "the critics failed this version"}]) + [
                        {"frame": "", "note": "Your last version was identical to one the critics already failed. "
                                              "Make a clearly different version that fixes the notes above."}]
                else:
                    rec.update(status="in review", version=ver, round=rnd)
                    film.save_state(st)
                    film.log("review", shot=shot, version=ver, round=rnd)
                    _live(film, phase="review", shot=shot, version=ver, round=rnd, builder="idle", index=shots.index(shot) + 1,
                          critics=[{"key": f"{c['id']}-{k + 1}", "critic": c["id"],
                                    "title": c.get("title", c["id"]) + (f" #{k + 1}" if int(c.get("votes", 1)) > 1 else ""),
                                    "state": "waiting", "attempt": 1, "note": ""}
                                   for c in cfg.get("critics") or [] for k in range(max(1, int(c.get("votes", 1))))])
                    frames = extract_frames(film, shot, ver, int(cfg.get("frames_per_shot", FRAMES_PER_SHOT)))
                    contact_sheet(frames, film.loop / "sheets" / f"{shot}-{ver}.png")
                    verdicts = []
                    for critic in cfg.get("critics") or []:
                        # "votes": that many independent fresh critics for this check; ALL must pass.
                        for vote in range(max(1, int(critic.get("votes", 1)))):
                            v = None
                            for attempt in range(3):               # an invalid critic is replaced by a fresh one
                                if stop is not None and stop.is_set():
                                    break
                                key = f"{critic['id']}-{vote + 1}"
                                _slot(film, key, state="looking", attempt=attempt + 1, note="",
                                      frames=len(frames), traps=len(_traps(film)))
                                v = run_critic(film, critic, brief, frames, _traps(film), cfg.get("critic_model") or "claude-sonnet-5-5")
                                first = (v.get("issues") or [{}])[0].get("note", "") if v.get("issues") else ""
                                _slot(film, key, state=("passed" if v["pass"] else "failed" if v["valid"] else "replaced"),
                                      note=(v.get("why") or first)[:160], seconds=v.get("seconds", 0))
                                film.log("critic", shot=shot, version=ver, round=rnd, critic=critic["id"], vote=vote + 1,
                                         attempt=attempt + 1, valid=v["valid"], passed=v["pass"], why=v.get("why", ""),
                                         issues=v.get("issues", [])[:6])
                                if v["valid"]:
                                    break
                            if v is None:                          # stopped before this critic ran
                                break
                            verdicts.append(v)
                            if not v["pass"]:
                                break
                        if verdicts and not verdicts[-1]["pass"]:
                            cur = _read(film.loop / "live.json", {})
                            for c in cur.get("critics") or []:
                                if c.get("state") == "waiting":
                                    c["state"] = "skipped"
                            _write(film.loop / "live.json", cur)
                            break                                  # one failing critic is enough for this round
                    # Stopped mid-round: a critic that was ended is not a verdict. Saving it would
                    # stick a failure to this file's hash, which it never earned.
                    if stop is not None and stop.is_set():
                        break
                    st = film.state(); rec = st["shots"].setdefault(shot, {})
                    rec["last_verdicts"] = verdicts
                    if verdicts and all(v["valid"] and v["pass"] for v in verdicts):
                        rec["passed"] = {"version": ver, "hash": h, "at": _now(), "critics": [v["critic"] for v in verdicts]}
                        rec["status"] = "passed"
                        film.save_state(st)
                        promote(film, shot, ver, "deliver")
                        film.log("passed", shot=shot, version=ver, round=rnd)
                        _live(film, phase="passed")
                        break
                    if not any(v["valid"] for v in verdicts):
                        # Nobody really looked (every critic missed a trap): the shot is not judged,
                        # so it is not rebuilt either. Fresh critics look again in the next round.
                        film.log("no_valid_critic", shot=shot, version=ver, round=rnd)
                        continue
                    if h not in rec.setdefault("failed_hashes", []):
                        rec["failed_hashes"].append(h)
                        film.save_state(st)
                    notes = [i for v in verdicts for i in (v.get("issues") or [])] or \
                        [{"frame": "", "note": "the critics failed this version"}]
                    last_notes = notes
                if not (cfg.get("build_cmd") or "").strip():
                    rec.update(status="no builder", why="the critics failed it; set build_cmd in loop.json so the loop can fix it")
                    film.save_state(st)
                    film.log("no_builder", shot=shot, version=ver)
                    break
                rec["status"] = "fixing"
                film.save_state(st)
                _live(film, phase="fixing", builder="working", builder_note="; ".join(n.get("note", "") for n in notes)[:200])
                new = _build(film, cfg, shot, ver, notes)
                _live(film, builder="done" if new else "failed", builder_made=new or "")
                if not new:
                    build_errors += 1
                    if build_errors >= 3:                          # a broken builder is a fault, not a review
                        rec.update(status="builder error", why="the builder failed 3 times in a row; see the log")
                        film.save_state(st)
                        film.log("builder_error", shot=shot, version=ver)
                        break
                    continue
                build_errors = 0
                film.log("built", shot=shot, src=ver, dst=new)
                ver = new
    finally:
        st = film.state()
        done = [s for s in shots if st["shots"].get(s, {}).get("status") == "passed"]
        finished = _now()
        # THE RESULT, and the only moment the director hears anything: every shot of the job passed
        # with every critic agreeing. Until then deliver/ holds no RESULT.json and the director
        # view says the loop is still working. A job with a shot that could not pass delivers nothing.
        res_path = film.root / "deliver" / "RESULT.json"
        if res_path.exists():
            res_path.unlink()
        # The record covers the WHOLE film, not only this job: after one shot was sent back and
        # passed again, the film is delivered only if every other shot is still passed too.
        film_shots = film.shot_ids()
        all_ok = bool(film_shots) and all(st["shots"].get(x, {}).get("status") in ("passed", "approved")
                                          and st["shots"].get(x, {}).get("passed") for x in film_shots)
        if shots and len(done) == len(shots) and all_ok:
            shots = film_shots
            _write(res_path, {
                "film": cfg.get("name") or film.root.name, "delivered": finished, "started": _read(film.job_path, {}).get("started", ""),
                "shots": [{"shot": s, "version": st["shots"][s]["passed"]["version"], "hash": st["shots"][s]["passed"]["hash"],
                           "critics": st["shots"][s]["passed"].get("critics", []), "rounds": st["shots"][s].get("round", 1)}
                          for s in shots]})
            film.log("delivered", total=len(shots))
        _write(film.job_path, {"active": False, "shots": shots, "finished": finished, "passed": len(done),
                               "started": _read(film.job_path, {}).get("started", "")})
        _live(film, phase="delivered" if res_path.exists() else "stopped", shot="", critics=[], builder="idle")
        film.log("job_done", passed=len(done), total=len(shots))
    return {"passed": len(done), "total": len(shots)}


def start(root: str, shots: list | None = None) -> dict:
    key = str(Path(root).resolve()).lower()
    cur = _RUNS.get(key)
    if cur and cur["thread"].is_alive():
        return {"ok": False, "error": "a loop is already running on this film"}
    _HALT.clear()
    stop = threading.Event()
    th = threading.Thread(target=run_job, args=(Film(root), shots, stop), name="video-loop", daemon=True)
    _RUNS[key] = {"thread": th, "stop": stop}
    th.start()
    return {"ok": True}


def stop_run(root: str) -> dict:
    cur = _RUNS.get(str(Path(root).resolve()).lower())
    if cur:
        cur["stop"].set()
    return {"ok": True}


def stop_all(wait: float = 15.0) -> dict:
    """Stop every loop of this process now: set each stop flag, end the critic and builder
    processes the loops started (their own PIDs only), and wait for the threads to finish their
    bookkeeping, which marks each job inactive and so releases the Stop hook."""
    _HALT.set()
    alive = [cur for cur in list(_RUNS.values()) if cur["thread"].is_alive()]
    for cur in _RUNS.values():
        cur["stop"].set()
    with _PROCS_LOCK:
        procs = list(_PROCS)
    for p in procs:
        _kill_tree(p)
    end = time.time() + wait
    for cur in alive:
        cur["thread"].join(timeout=max(0.0, end - time.time()))
    return {"ok": True, "stopped": len(alive), "ended_processes": len(procs),
            "still_running": sum(1 for cur in alive if cur["thread"].is_alive())}


def running(root: str) -> bool:
    cur = _RUNS.get(str(Path(root).resolve()).lower())
    return bool(cur and cur["thread"].is_alive())


def approve(root: str, shot: str) -> dict:
    """The director approves the passed version: it becomes the start of every later version."""
    film = Film(root)
    st = film.state()
    rec = st["shots"].get(shot, {})
    p = rec.get("passed") or {}
    if not p:
        return {"ok": False, "error": "only a version that passed the critics can be approved"}
    if film.vhash(shot, p["version"]) != p["hash"]:
        return {"ok": False, "error": "the files changed after the critics passed them"}
    promote(film, shot, p["version"], "approved")
    rec["approved"] = {"version": p["version"], "hash": p["hash"], "at": _now()}
    rec["status"] = "approved"
    film.save_state(st)
    film.log("approved", shot=shot, version=p["version"])
    return {"ok": True, "version": p["version"]}


def new_version_from_approved(root: str, shot: str) -> dict:
    """Start the next round of changes from the last approved version, never from older work."""
    film = Film(root)
    rec = film.state()["shots"].get(shot, {})
    a = rec.get("approved") or {}
    if not a:
        return {"ok": False, "error": "nothing approved yet for this shot"}
    dst = _next_version(film, shot)
    src = film.vdir(shot, a["version"])
    d = film.vdir(shot, dst)
    d.mkdir(parents=True)
    for m in film.media(src):
        shutil.copy2(m, d / m.name)
    _write(d / "version.json", {"parent": a["version"], "made": _now(), "from_approved": True})
    film.log("new_version", shot=shot, version=dst, parent=a["version"])
    return {"ok": True, "version": dst}


# --------------------------------------------------------------------------- status for the UI

def status(root: str) -> dict:
    film = Film(root)
    if not film.root.exists():
        return {"ok": False, "error": "folder not found"}
    cfg = film.config()
    st = film.state()
    shots = []
    for sid in film.shot_ids():
        rec = st["shots"].get(sid, {})
        vs = film.versions(sid)
        cur = vs[-1] if vs else ""
        sheet = film.loop / "sheets" / f"{sid}-{rec.get('version') or cur}.png"
        status_ = rec.get("status") or "waiting"
        # A newer version than the one that passed is unchecked, whatever the shot was before.
        if status_ in ("passed", "approved") and cur and cur != (rec.get("passed") or {}).get("version"):
            status_ = "waiting"
        shots.append({"id": sid, "versions": vs, "current": cur, "status": status_,
                      "round": rec.get("round", 0), "why": rec.get("why", ""),
                      "passed": rec.get("passed"), "approved": rec.get("approved"),
                      "verdicts": rec.get("last_verdicts") or [],
                      "brief": (cfg.get("shots") or {}).get(sid, {}).get("brief", ""),
                      "sheet": str(sheet) if sheet.exists() else ""})
    job = _read(film.job_path, {})
    result = _read(film.root / "deliver" / "RESULT.json", None) if not running(root) else None
    files = []
    if result:
        d = film.root / "deliver"
        files = [{"path": str(p.relative_to(d)).replace("\\", "/"), "kb": round(p.stat().st_size / 1024)}
                 for p in sorted(d.rglob("*")) if p.is_file()]
    return {"ok": True, "root": str(film.root), "name": cfg.get("name") or film.root.name, "shots": shots, "result": result,
            "deliver_files": files, "live": _read(film.loop / "live.json", {}),
            "job": job, "running": running(root), "guard": guard_installed(film),
            "traps": len(list((film.loop / "traps").glob("*.*"))) if (film.loop / "traps").exists() else 0,
            "critics": [c["id"] for c in cfg.get("critics") or []], "model": cfg.get("critic_model"),
            "builder": bool((cfg.get("build_cmd") or "").strip()), "events": film.events(80)}


# ------------------------------------------------------------------------------- the guard

GUARD = r'''"""Video Loop guard - Claude Code hooks for this film folder (made by the Asset Studio).

Stop:        refuses to end the turn while .loop/job.json has an active job with a shot that has
             no critic pass. So the director is not messaged before the work is really done.
PreToolUse:  refuses any agent write into approved/, deliver/ or .loop/state.json. Only the
             loop's promote step writes there, and only for files with a recorded pass.
Critic and builder runs set LOOP_ROLE and are not held by the Stop rule.
"""
import json, os, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PROTECTED = ("approved", "deliver")


def deny(reason):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                             "permissionDecisionReason": reason}}))
    sys.exit(0)


def main():
    try:
        ev = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return 0
    name = ev.get("hook_event_name", "")
    if name == "Stop":
        if os.environ.get("LOOP_ROLE"):
            return 0
        try:
            job = json.loads((ROOT / ".loop" / "job.json").read_text(encoding="utf-8"))
        except Exception:
            return 0
        try:
            state = json.loads((ROOT / ".loop" / "state.json").read_text(encoding="utf-8"))
        except Exception:
            state = {}                    # no state yet means nothing has passed - never "done"
        if not job.get("active"):
            return 0
        open_ = [s for s in job.get("shots", []) if state.get("shots", {}).get(s, {}).get("status") not in ("passed", "approved")]
        if open_:
            print(json.dumps({"decision": "block", "reason":
                "The video loop job is not finished: " + ", ".join(open_[:8]) +
                " have no critic pass yet. Do not report to the director. Keep the loop running "
                "(python .loop/loop.py run) and wait until every shot has passed."}))
        return 0
    if name == "PreToolUse":
        tool = ev.get("tool_name", "")
        ti = ev.get("tool_input") or {}
        paths = [str(ti.get(k) or "") for k in ("file_path", "path", "notebook_path")]
        if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
            for p in paths:
                rel = p.replace("\\", "/").lower()
                if any(f"/{d}/" in rel or rel.startswith(d + "/") for d in PROTECTED) or rel.endswith(".loop/state.json"):
                    deny("approved/ and deliver/ are written only by the loop, for shots the critics passed.")
        if tool in ("Bash", "PowerShell"):
            cmd = str(ti.get("command") or "").replace("\\", "/").lower()
            if re.search(r"(approved|deliver)/", cmd) and re.search(r"\b(cp|mv|copy|move|rm|del|ffmpeg|tee|robocopy|xcopy|set-content|out-file|copy-item|move-item)\b|>", cmd):
                deny("approved/ and deliver/ are written only by the loop, for shots the critics passed.")
            if ".loop/state.json" in cmd and re.search(r">|\b(rm|del|mv|cp|set-content|out-file)\b", cmd):
                deny("the loop state is written only by the loop.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
'''


def guard_installed(film: Film) -> bool:
    return (film.root / ".claude" / "hooks" / "loop_guard.py").exists() and (film.loop / "loop.py").exists()


def install_guard(root: str) -> dict:
    """Write the hooks into the film's .claude/settings.json (merged, never overwritten) and copy
    this runner to .loop/loop.py, so the film works in any Claude Code, Studio or not."""
    film = Film(root)
    hooks_dir = film.root / ".claude" / "hooks"
    hooks_dir.mkdir(parents=True, exist_ok=True)
    (hooks_dir / "loop_guard.py").write_text(GUARD, encoding="utf-8")
    film.loop.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(Path(__file__), film.loop / "loop.py")
    sp = film.root / ".claude" / "settings.json"
    cfg = _read(sp, {})
    cmd = 'python "$CLAUDE_PROJECT_DIR/.claude/hooks/loop_guard.py"'
    hooks = cfg.setdefault("hooks", {})
    for ev, matcher in (("Stop", ""), ("PreToolUse", "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell")):
        lst = hooks.setdefault(ev, [])
        if not any("loop_guard.py" in json.dumps(e) for e in lst):
            lst.append({"matcher": matcher, "hooks": [{"type": "command", "command": cmd, "timeout": 10}]})
    _write(sp, cfg)
    if not film.cfg_path.exists():
        _write(film.cfg_path, {k: v for k, v in DEFAULT_CONFIG.items()})
    film.log("guard_installed")
    return {"ok": True}


# ------------------------------------------------------------------------------- demo film

def _draw_person(d, cx, cy, s, col, extra_hand=False, bad_knee=False, extra_leg=False):
    """A simple character: head, body, two arms with hands, two legs. Defects are drawn on request."""
    lw = max(3, s // 12)
    d.ellipse([cx - s * .35, cy - s * 1.6, cx + s * .35, cy - s * .9], fill=(250, 220, 190), outline=(40, 40, 40), width=2)
    d.line([cx, cy - s * .9, cx, cy + s * .4], fill=col, width=lw * 2)
    for side in (-1, 1):
        ex, ey = cx + side * s * .55, cy - s * .35
        hx, hy = cx + side * s * .9, cy + s * .05
        d.line([cx, cy - s * .7, ex, ey, hx, hy], fill=col, width=lw)
        d.ellipse([hx - s * .12, hy - s * .12, hx + s * .12, hy + s * .12], fill=(250, 220, 190), outline=(40, 40, 40))
        kx, ky = cx + side * s * .25, cy + s * .9
        fx, fy = cx + side * s * .3, cy + s * 1.45
        if bad_knee and side == 1:
            kx, ky = cx + s * .05, cy + s * .55
            fx, fy = cx + s * .75, cy + s * .25                    # the leg folds up and backwards
        d.line([cx, cy + s * .4, kx, ky, fx, fy], fill=(50, 60, 90), width=lw)
    if extra_leg:
        d.line([cx, cy + s * .4, cx + s * .02, cy + s * .95, cx - s * .05, cy + s * 1.45], fill=(50, 60, 90), width=lw)
    if extra_hand:
        ex, ey, hx, hy = cx + s * .45, cy - s * .05, cx + s * .7, cy + s * .35
        d.line([cx, cy - s * .3, ex, ey, hx, hy], fill=col, width=lw)
        d.ellipse([hx - s * .12, hy - s * .12, hx + s * .12, hy + s * .12], fill=(250, 220, 190), outline=(40, 40, 40))


def render_demo_shot(dst: Path, spec: dict, fix: set) -> None:
    """Draw one demo shot as a short MP4 (or PNG frames if ffmpeg is missing)."""
    from PIL import Image, ImageDraw
    dst.mkdir(parents=True, exist_ok=True)
    tmp = dst / "_frames"
    tmp.mkdir(exist_ok=True)
    defects = set(spec.get("defects", [])) - fix
    for i in range(8):
        im = Image.new("RGB", (640, 360), tuple(spec.get("bg", [180, 210, 240])))
        d = ImageDraw.Draw(im)
        d.rectangle([0, 290, 640, 360], fill=(90, 160, 90))
        x = 160 + i * 40 + int(spec.get("jitter", 0))
        _draw_person(d, x, 200, 70, tuple(spec.get("shirt", [220, 40, 40])),
                     extra_hand="extra_hand" in defects and 2 <= i <= 6,
                     bad_knee="bad_knee" in defects and 3 <= i <= 7,
                     extra_leg="extra_leg" in defects and 3 <= i <= 7)
        d.text((12, 10), spec.get("title", ""), fill=(20, 20, 20))
        im.save(tmp / f"{i:03d}.png")
    ff = ffmpeg()
    if ff:
        subprocess.run([ff, "-y", "-v", "error", "-framerate", "4", "-i", str(tmp / "%03d.png"), "-pix_fmt", "yuv420p",
                        str(dst / "shot.mp4")], capture_output=True, timeout=120, creationflags=_NF)
        shutil.rmtree(tmp, ignore_errors=True)
    else:
        for p in tmp.iterdir():
            shutil.move(str(p), dst / p.name)
        tmp.rmdir()


DEMO_BUILDER = r'''"""Demo builder: a fresh generation each time, fixing what the critics or the client named."""
import json, random, sys
from pathlib import Path
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / ".loop"))
import loop
shot, src, dst, notes = sys.argv[1], sys.argv[2], Path(sys.argv[3]), sys.argv[4]
base = json.loads((root / ".loop" / "demo_specs.json").read_text())[shot]
spec = json.loads((Path(src) / "spec.json").read_text()) if (Path(src) / "spec.json").exists() else dict(base)
said = " ".join(n.get("note", "") for n in json.loads(Path(notes).read_text())).lower()
fixed = set(json.loads((Path(src) / "fixed.json").read_text())) if (Path(src) / "fixed.json").exists() else set()
if any(w in said for w in ("hand", "arm", "limb")):
    fixed.add("extra_hand")
if any(w in said for w in ("knee", "leg", "joint", "bend", "twist")):
    fixed.update({"bad_knee", "extra_leg"})
COLOURS = {"red": [220, 40, 40], "blue": [40, 80, 220], "green": [40, 170, 80], "yellow": [230, 190, 30],
           "orange": [240, 130, 30], "purple": [140, 60, 200], "black": [30, 30, 30], "white": [240, 240, 240]}
for name, rgb in COLOURS.items():
    if "client" in said and name in said and "shirt" in said:
        spec["shirt"] = rgb
        spec["title"] = spec["title"].rsplit(",", 1)[0] + f", {name} shirt"
spec["jitter"] = random.randint(-14, 14)        # a new generation is never byte-identical to the last
loop.render_demo_shot(dst, spec, fixed)
(dst / "fixed.json").write_text(json.dumps(sorted(fixed)))
(dst / "spec.json").write_text(json.dumps(spec))
'''


def make_demo(root: str) -> dict:
    """A small test film: 4 shots, two with defects, a trap frame and a builder that fixes them."""
    film = Film(root)
    film.root.mkdir(parents=True, exist_ok=True)
    specs = {
        "shot01": {"title": "SHOT 01 - runner, red shirt", "shirt": [220, 40, 40], "defects": []},
        "shot02": {"title": "SHOT 02 - runner, blue shirt", "shirt": [40, 80, 220], "defects": ["extra_hand"]},
        "shot03": {"title": "SHOT 03 - runner, yellow shirt", "shirt": [230, 190, 30], "defects": ["extra_leg"]},
        "shot04": {"title": "SHOT 04 - runner, green shirt", "shirt": [40, 170, 80], "defects": []},
    }
    for sid, spec in specs.items():
        v = film.vdir(sid, "v001")
        if not v.exists():
            render_demo_shot(v, spec, set())
            _write(v / "version.json", {"parent": "", "made": _now()})
    _write(film.loop / "demo_specs.json", specs)
    from PIL import Image, ImageDraw
    (film.loop / "traps").mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", (640, 360), (180, 210, 240))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 290, 640, 360], fill=(90, 160, 90))
    _draw_person(d, 320, 200, 70, (220, 40, 40), extra_hand=True)
    im.save(film.loop / "traps" / "trap-extra-hand.png")
    im = Image.new("RGB", (640, 360), (180, 210, 240))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 290, 640, 360], fill=(90, 160, 90))
    _draw_person(d, 300, 200, 70, (40, 80, 220), extra_leg=True)
    im.save(film.loop / "traps" / "trap-extra-leg.png")
    (film.loop / "demo_builder.py").write_text(DEMO_BUILDER, encoding="utf-8")
    cfg = dict(DEFAULT_CONFIG)
    cfg["name"] = "Demo film"
    cfg["build_cmd"] = f'"{sys.executable}" .loop/demo_builder.py {{shot}} "{{src}}" "{{dst}}" "{{notes}}"'
    cfg["shots"] = {sid: {"brief": f"One simple cartoon character in a {s['title'].split(', ')[1]} moves from left to right on grass under a blue sky."}
                    for sid, s in specs.items()}
    _write(film.cfg_path, cfg)
    install_guard(str(film.root))
    film.log("demo_made", shots=list(specs))
    return {"ok": True, "root": str(film.root)}


# ------------------------------------------------------------------------------------ CLI

def _cli(argv: list) -> int:
    root = os.environ.get("LOOP_FILM") or str(Path(__file__).resolve().parents[1])
    cmd = argv[1] if len(argv) > 1 else "status"
    if cmd == "run":
        print(json.dumps(run_job(Film(root), argv[2:] or None)))
    elif cmd == "approve" and len(argv) > 2:
        print(json.dumps(approve(root, argv[2])))
    elif cmd == "next" and len(argv) > 2:
        print(json.dumps(new_version_from_approved(root, argv[2])))
    elif cmd == "install":
        print(json.dumps(install_guard(root)))
    else:
        s = status(root)
        for sh in s.get("shots", []):
            print(f"{sh['id']:10s} {sh['status']:10s} {sh['current']}  approved={((sh.get('approved') or {}).get('version') or '-')}")
    return 0


if __name__ == "__main__":
    sys.exit(_cli(sys.argv))
