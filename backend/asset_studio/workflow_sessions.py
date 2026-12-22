"""Workspace conversations as workflow runs. Only discovered sessions can be looked up."""
from __future__ import annotations

import logging
import re
import time
from collections import Counter
from functools import lru_cache
from itertools import islice
from pathlib import Path

from . import cc_session, mission, subagents
from .agent_runtime import codex_app

log = logging.getLogger(__name__)
_MESH = {".glb", ".obj", ".ply", ".stl", ".gltf", ".fbx", ".blend", ".usd", ".usdz"}
_IMAGES = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
_MODEL = re.compile(r"(?i)(?:blender|mcp__kiln|\bbpy\b|\b3d\s+(?:asset|model|mesh|scene|render)|"
                    r"\b(?:export|build|create|generate)[_ -]mesh|\.(?:glb|gltf|blend|fbx|obj|stl|ply|usdz?)\b)")
_PATH = re.compile(r"""(?i)(?:[a-z]:)?[^\s"'<>|(){}\[\],;=]+?\.(?:png|jpe?g|webp|gif|glb|gltf|blend|fbx|obj|stl|ply|usdz?)\b""")


def roots(default):
    yield "", default
    seen = set()
    for prefix, home in mission.alt_homes().items():
        if home not in seen:
            seen.add(home)
            yield prefix, mission._alt_home(home) / "projects"


def _mtime(path):
    try:
        return path.stat().st_mtime
    except OSError:
        return 0


def _candidates():
    work = cc_session.live_status()["work"]
    rows = []
    for prefix, root in roots(mission.claude_projects_dir()):
        for folder in root.glob("*"):
            pid = prefix + folder.name
            if not folder.is_dir():
                continue
            live = cc_session._live.get(pid)
            active = (live.session_id if live else "") or mission.active_session_id(pid)
            paths = list(folder.glob("*.jsonl"))
            if not active and pid in work and paths:
                active = max(paths, key=_mtime).stem
            for path in paths:
                mt = _mtime(path)
                if not mt:
                    continue
                rows.append((pid, path.stem, path, mt, work.get(pid) if active == path.stem else None,
                             prefix[:-2] or "claude", {}))
    for f in codex_app._PROJECTS.glob("*.json"):
        pid = "codex--" + f.stem
        idx = codex_app._index(f.stem)
        for sid, meta in (idx.get("threads") or {}).items():
            if not isinstance(meta, dict):
                continue
            path = codex_app._log_path(sid)
            try:
                mt = path.stat().st_mtime
            except OSError:
                mt = meta.get("updated") or meta.get("created") or 0
            rows.append((pid, sid, path, mt, work.get(pid) if idx.get("active") == sid else None,
                         "codex", meta))
    # Include launches even before the first transcript has been flushed.
    matched = {r[0] for r in rows if r[4]}
    for pid, busy in work.items():
        if pid not in matched:
            rows.append((pid, "pending", None, time.time(), busy, busy["agent"], {}))
    for pid, meta in list(cc_session.cli_runs.items()):
        if cc_session.last_agent(pid) == "claude":
            continue
        path = cc_session.SESS_DIR / (pid + ".log")
        mt = _mtime(path)
        if mt:
            busy = {"activity": "Running"} if meta["proc"].poll() is None else None
            rows.append((pid, "cli", path, mt, busy, "cli", meta))
    rows.sort(key=lambda r: (bool(r[4]), r[3]), reverse=True)
    return rows


@lru_cache(maxsize=48)
def _feed(pid, sid, path, stamp):
    feed = mission.project_feed(pid, 100, sid)
    lines = feed.get("lines", [])
    start = next((i for i in reversed(range(len(lines))) if lines[i]["kind"] == "user"
                  and not lines[i].get("btw")), 0)
    lines = lines[start:]
    cwd = model = ""
    if not pid.startswith("codex--"):
        cwd = mission._meta_from_head(path).get("cwd", "")
        for rec in reversed(mission._tail_entries_cached(path, 256)):
            model = (rec.get("message") or {}).get("model")
            if model and model != "<synthetic>":
                break
    return lines, cwd, model or ""


def _events(lines):
    out = []
    for line in lines:
        kind = line.get("kind")
        if kind == "tool":
            tool = line.get("tool") or line.get("title") or "Tool"
            value = line.get("command") or line.get("subtitle") or line.get("title")
            out.append(dict(kind="tool", tool=tool, verb=tool, text=str(value or "")[:1200]))
        elif kind in ("text", "result") and line.get("text"):
            out.append(dict(kind="text", text=str(line["text"])[:2400]))
    return out


def _outputs(cwd, evidence, start, end):
    """Only show files written during this turn. Never walk the entire project."""
    if not cwd or not Path(cwd).is_absolute() or not start:
        return []
    root = Path(cwd).resolve()
    found = {}

    def add(p):
        try:
            if p.suffix.lower() not in _MESH | _IMAGES or p.anchor.lower() != root.anchor.lower():
                return
            p = p.resolve()
            if not p.is_relative_to(root) or not p.is_file():
                return
            st = p.stat()
            if not st.st_size or not start - 1 <= st.st_mtime <= end + 2:
                return
            if p.name.startswith("paste-"):
                return
            found[p] = dict(path=str(p), name=p.name, modified=int(st.st_mtime * 1000),
                            kind="image" if p.suffix.lower() in _IMAGES else "model")
        except (ValueError, OSError):
            pass

    quoted = re.findall(r"""["'`]([^"'`\n]{1,400})["'`]""", evidence)
    for raw in list(dict.fromkeys(_PATH.findall(evidence) + [q for q in quoted
                         if Path(q).suffix.lower() in _MESH | _IMAGES]))[-64:]:
        if raw.startswith(("\\\\", "//")):
            continue
        add(root / raw)
    for folder in ("", "renders", "render", "output", "outputs", "exports", "models",
                   "previews", ".studio-uploads", "assets", "blender"):
        try:
            d = root / folder
            if d.is_dir() and d.resolve().is_relative_to(root):
                for p in islice(d.iterdir(), 500):
                    add(p)
        except OSError:
            continue
    files = sorted(found.values(), key=lambda o: -o["modified"])
    # Keep a mesh available even when dozens of turntable frames were saved after it.
    mesh = next((f for f in files if f["kind"] == "model"), None)
    if mesh and mesh not in files[:24]:
        return files[:23] + [mesh]
    return files[:24]


def _children(pid, sid, lines, start, busy):
    children = {}
    for e in lines:
        a = e.get("agent") or {}
        if a.get("agent_id"):
            children[a["agent_id"]] = a
    if pid.startswith("codex--"):
        bare = codex_app.bare(pid)
        subs = dict(codex_app._index(bare).get("subs") or {})
        subs.update(codex_app.live_children(bare))
        # Follow the parent chain even when the spawn has scrolled out of the feed.
        parents = {sid}
        seen = set()
        while parents:
            seen.update(parents)
            parents = {aid for aid, info in subs.items() if info.get("parent") in parents} - seen
        for aid in sorted((seen - {sid}) | children.keys(), key=lambda key: subs.get(key, {}).get("started") or 0):
            if aid in subs:
                info = subs[aid]
                card = codex_app._agent_card(aid, info, "", 0)["agent"]
                card["activity"] = {"detail": info.get("activity") if info.get("running") else ""}
                card["earlier"] = bool(info.get("ended") and info["ended"] < start - 1 and not info.get("running"))
                children[aid] = card
    elif busy or children or (mission.project_dir(pid)[1] / sid / "subagents").is_dir():
        for a in subagents.list_for(pid, session=sid)["agents"]:
            if a.get("running") or a.get("open") or a.get("updated", 0) >= start - 1 or a["agent_id"] in children:
                children[a["agent_id"]] = a
    return children


def _snapshot(row, detail=False, target=""):
    pid, sid, path, mt, work, engine, meta = row
    state = cc_session.live_state(pid) if work else {}
    name = {"codex": "OpenAI Codex", "claude": "Claude Code", "deepseek": "DeepSeek"}.get(engine, engine.title())
    if path is None:
        lines, cwd, model = [], "", state.get("model", "")
    elif engine == "cli":
        name = meta["name"]
        lines = [dict(kind="user", text=meta["task"], at=meta["started"])]
        lines.extend(dict(kind="text", text=s) for s in cc_session.log_tail(pid).splitlines())
        cwd, model = meta["cwd"], meta["model"]
    else:
        lines, cwd, model = _feed(pid, sid, path, mt)
        cwd = meta.get("cwd") or cwd
        model = state.get("model") or meta.get("model") or model
    start = next((e["at"] for e in lines if e.get("at")), mt)
    if work and work.get("elapsed"):
        start = min(start, time.time() - work["elapsed"])
    task = next((e["text"] for e in lines if e["kind"] == "user"), meta.get("title") or "")
    activity = ((work or {}).get("command") or {}).get("activity") or (work or {}).get("activity") or ""
    children = {} if engine == "cli" or path is None else _children(pid, sid, lines, start, work)
    turn = next((e for e in reversed(lines) if e["kind"] == "turn"), {})
    model = model or turn.get("model") or ""
    primary = dict(description=name, model=model, prompt=task, running=bool(work),
                   tokens=state.get("tokens") or turn.get("tokens"), activity={"detail": activity})
    if not work:
        primary["result"] = next((e.get("text") for e in reversed(lines) if e["kind"] == "text"), "")
    if engine == "cli" and meta["proc"].poll() not in (0, None):
        primary["status"] = "failed"
    if start:
        peer_session = "cli-" + str(meta["proc"].pid) if engine == "cli" else sid
        for key, co in cc_session.companion_state(pid, peer_session).items():
            if co["ts"] >= start - 2 or co["running"]:
                children["co-" + key] = dict(description=co["agent"], running=co["running"],
                    result=co["text"], prompt=co["task"], model=co["model"],
                    status="failed" if co["error"] else "completed")
    agents = []
    evidence = []
    texts = []   # every agent's text, so a run that is not 3D work still finds the pictures it saved
    for aid, info in {"main": primary, **children}.items():
        if target and target != aid:
            continue
        running = info.get("running") or info.get("open")
        status = "running" if running else ("error" if info.get("status") in ("error", "failed") else "done")
        prompt = info.get("prompt") or ""
        result = info.get("result") or ""
        if aid == "main":
            events = _events(lines)
            if state.get("text") and state.get("kind") == "text":
                events.append(dict(kind="text", text=state["text"]))
        elif aid.startswith("co-"):
            events = [dict(kind="text", text=result)]
        elif target or (not info.get("earlier") and (running or (detail and len(agents) <= 12))):
            if engine == "codex":
                events = _events(codex_app.events_for(aid, codex_app.bare(pid), cwd, tail_bytes=256*1024)[-80:])
            else:
                events = _events(subagents.detail(pid, aid, 80).get("lines", []))
        else:
            events = []
        counts = Counter(e["tool"] for e in events if e.get("tool"))
        if target:
            return dict(events=events, prompt=prompt, toolCounts=[dict(name=k, count=n) for k,n in counts.most_common()],
                        files=[])
        last = next((e for e in reversed(events) if e["kind"] == "tool"), {})
        act = info.get("activity") or {}
        summary = act.get("detail") or last.get("text") or result
        if not summary and events:
            summary = events[-1]["text"]
        label = info.get("description") or info.get("agent_type") or "Agent"
        text = "\n".join([label, prompt[:500], summary, result[:1200]] +
                         [e.get("tool", "") + " " + e["text"] for e in events[-50:]])
        # Search output and quoted source files often mention Blender in unrelated runs.
        commands = [e["tool"] + " " + e["text"] for e in events if e.get("tool")
                    and not re.search(r"(?i)^(?:rg|grep|git diff|select-string)\s", e["text"])]
        signals = [label, prompt[:500], act.get("detail") or "", *commands]
        if engine == "cli" or aid.startswith("co-"):
            signals.append(text)
        modeling = not info.get("earlier") and any(_MODEL.search(v) for v in signals)
        if modeling:
            evidence.append(text)
        elif not info.get("earlier"):
            texts.append(text)
        agents.append(dict(index=len(agents), agentId=aid, label=label,
                           phaseIndex=1 if info.get("earlier") else 0,
                           phaseTitle="Earlier in this conversation" if info.get("earlier") else "",
                           model=info.get("model") or "", state=status, rawState=status, modeling=modeling,
                           tokens=info.get("tokens") or 0, toolCalls=info.get("tools") or sum(counts.values()),
                           durationMs=info.get("ms") or 0, lastTool=act.get("tool") or ("" if act else last.get("tool", "")),
                           lastToolSummary=summary[:240], promptPreview=prompt[:240], resultPreview=result[:240],
                           lastProgressAt=int((info.get("updated") or mt)*1000), attempt=1))
    if target:
        return None
    running = sum(a["state"] == "running" for a in agents)
    errors = sum(a["state"] == "error" for a in agents)
    end = time.time() if running else mt
    out = dict(project_id=pid, project_name=Path(cwd).name or pid, runId="chat-" + sid, name=name,
               task=task[:240], description="", status="running" if running else "error" if errors else "completed",
               live=bool(running), agentCount=len(agents), done=len(agents)-running-errors, running=running,
               error=errors, errorMsg="", phaseCount=0, curPhase=0, startMs=int(start*1000), updatedMs=int(mt*1000),
               durationMs=max(0, int((end-start)*1000)), totalTokens=sum(a["tokens"] for a in agents),
               totalToolCalls=sum(a["toolCalls"] for a in agents), modeling=bool(evidence), defaultModel=model)
    if detail:
        out.update(agents=agents, phases=[], logs=[], taskFull=task, result="", summary="", scriptName="",
                   path=cwd, outputs=_outputs(cwd, "\n".join(evidence or texts), start, end))
    return out


def summaries():
    for i, row in enumerate(_candidates()):
        if i >= 40 and not row[4]:
            break
        try:
            yield _snapshot(row)
        except Exception:
            log.exception("Failed to load workflow session %s", row[1])


def lookup(pid, rid, agent=""):
    for row in _candidates():
        if row[0] == pid and "chat-" + row[1] == rid:
            return _snapshot(row, True, agent)
    return None

