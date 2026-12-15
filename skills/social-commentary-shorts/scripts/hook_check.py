"""Hook check: measures the first seconds of a Short (what decides "stayed to watch") and the loop seam.

usage: python hook_check.py <video.mp4> [more.mp4 ...] [--sheet DIR]

For each video it prints (and with --sheet saves a 0-3 s contact sheet, 6 frames a second):
  length          seconds (top countdowns: 20-26 s)
  sound_onset     first moment the audio is above -35 dBFS (target: 0.00-0.15 s - never a silent start)
  loud_0_2s       loudness of the first 2 s in LUFS (information only: 100M+ countdowns range from -28 to -14)
  motion_0_1s     mean picture change per frame in the first second (0-255 luma; target: >= 6; < 3 = a still opening)
  first_cut       time of the first hard cut (target: 2.2-4.5 s; 100M+ countdowns: 2.4-3.9 s - the first clip pays off first)
  cuts_per_10s    hard cuts per 10 s (100M+ countdowns: about 3.5-6)
  loop_diff       picture difference between the last and the first frame (information only: most 100M+ countdowns do not loop)
  verdict         the measurable rules that fail. The rules that decide most swipes (title test, subject size, #1 tease)
                  cannot be measured here: check them by eye on the 0-3 s sheet with the gate in references/top5-playbook.md.

Needs ffmpeg and ffprobe on PATH. Python 3.10+, no extra packages.
"""
from __future__ import annotations

import json
import math
import re
import subprocess
import sys
from pathlib import Path

_NOWIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def run(args: list[str]) -> str:
    r = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", creationflags=_NOWIN)
    return (r.stdout or "") + (r.stderr or "")


def length(p: Path) -> float:
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(p)])
    try:
        return float(json.loads(out[out.index("{"):])["format"]["duration"])
    except Exception:  # noqa: BLE001
        return 0.0


def sound_onset(p: Path) -> float | None:
    # RMS of 50 ms windows; the first window above -35 dBFS
    out = run(["ffmpeg", "-hide_banner", "-nostats", "-t", "6", "-i", str(p), "-vn", "-ac", "1", "-ar", "8000", "-af",
               "asetnsamples=n=400:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level", "-f", "null", "-"])
    t = None
    for m in re.finditer(r"pts_time:([\d.]+)|RMS_level=([-\w.]+)", out):
        if m.group(1):
            t = float(m.group(1))
        elif m.group(2) and t is not None:
            try:
                if float(m.group(2)) > -35:
                    return round(t, 2)
            except ValueError:
                pass
    return None


def loud_first(p: Path, secs: float = 2.0) -> float | None:
    out = run(["ffmpeg", "-hide_banner", "-nostats", "-t", str(secs), "-i", str(p), "-vn", "-af", "ebur128", "-f", "null", "-"])
    m = re.findall(r"I:\s*(-?[\d.]+)\s*LUFS", out)
    return float(m[-1]) if m else None


def motion_first(p: Path, secs: float = 1.0) -> float:
    out = run(["ffmpeg", "-hide_banner", "-nostats", "-t", str(secs), "-i", str(p), "-vf", "scale=270:-2,signalstats,metadata=print:key=lavfi.signalstats.YDIF",
               "-f", "null", "-"])
    v = [float(x) for x in re.findall(r"YDIF=([\d.]+)", out)][1:]
    return round(sum(v) / len(v), 2) if v else 0.0


def cuts(p: Path) -> list[float]:
    out = run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-vf", "scale=270:-2,scdet=threshold=8", "-f", "null", "-"])
    return [round(float(x), 2) for x in re.findall(r"lavfi\.scd\.time:\s*([\d.]+)", out)]


def frame_png(p: Path, t: float, out: Path) -> None:
    run(["ffmpeg", "-v", "error", "-y", "-ss", f"{max(0.0, t):.3f}", "-i", str(p), "-frames:v", "1", "-vf", "scale=90:160", "-f", "rawvideo",
         "-pix_fmt", "gray", str(out)])


def loop_diff(p: Path, dur: float, tmp: Path) -> float | None:
    a, b = tmp / "_first.raw", tmp / "_last.raw"
    frame_png(p, 0.0, a)
    frame_png(p, dur - 0.07, b)
    try:
        x, y = a.read_bytes(), b.read_bytes()
    except OSError:
        return None
    finally:
        pass
    n = min(len(x), len(y))
    if not n:
        return None
    d = sum(abs(x[i] - y[i]) for i in range(n)) / n
    for f in (a, b):
        f.unlink(missing_ok=True)
    return round(d, 1)


def sheet(p: Path, out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{p.stem}_0-3s.jpg"
    run(["ffmpeg", "-v", "error", "-y", "-t", "3", "-i", str(p), "-vf", "fps=6,scale=180:-2,tile=9x2", "-frames:v", "1", str(out)])
    return out


def check(p: Path, sheet_dir: Path | None) -> dict:
    dur = length(p)
    cs = cuts(p)
    r = {"file": p.name, "length": round(dur, 2), "sound_onset": sound_onset(p), "loud_0_2s": loud_first(p), "motion_0_1s": motion_first(p),
         "first_cut": cs[0] if cs else None, "cuts_per_10s": round(len(cs) / dur * 10, 2) if dur else 0, "loop_diff": loop_diff(p, dur, p.parent)}
    bad = []
    if r["sound_onset"] is None or r["sound_onset"] > 0.15:
        bad.append(f"silent start ({r['sound_onset']} s): sound must start on frame 1")
    if r["motion_0_1s"] < 3:
        bad.append(f"still opening (motion {r['motion_0_1s']}): the subject must already move in frame 1")
    if r["first_cut"] is not None and r["first_cut"] < 2.2:
        bad.append(f"first cut at {r['first_cut']} s: the first clip must pay off before the cut (100M+ countdowns: 2.4-3.9 s)")
    if r["first_cut"] is None or r["first_cut"] > 4.5:
        bad.append(f"first cut at {r['first_cut']} s: renew the curiosity before 4.5 s")
    if dur > 27:
        bad.append(f"long ({dur:.1f} s): top countdowns run 20-26 s")
    r["verdict"] = "PASS" if not bad else "; ".join(bad)
    if sheet_dir:
        r["sheet"] = str(sheet(p, sheet_dir))
    return r


if __name__ == "__main__":
    args = sys.argv[1:]
    sd = None
    if "--sheet" in args:
        i = args.index("--sheet")
        sd = Path(args[i + 1])
        args = args[:i] + args[i + 2:]
    for a in args:
        print(json.dumps(check(Path(a), sd), ensure_ascii=False), flush=True)
