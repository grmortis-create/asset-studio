"""Every local dev server on this PC: what it serves, from which folder, on which port, since when.

WHY (2026-11-22): the RAM was at 24 of 31 GB and nobody could say what the 30-odd node and
python processes were. Agents start a Vite or a `server/index.js` for a test, and the process
stays for weeks: one Vite on port 5179 had run since 21 October. Task Manager shows them all as
"Node.js JavaScript Runtime", with no folder and no port, so the only way to learn what one serves
was a command line in PowerShell.

A dev server here is a node / python / bun / deno / workerd process that LISTENS on a TCP port.
The launchers above it (npx-cli, cmd.exe, a venv python stub) hold no port; they are grouped into
the server they started, so a stop ends the whole tree and a row shows the memory of the tree.

`classify()` is pure (tested without a single real process). `scan()` reads the machine.
`stop()` ends a tree by PID, and only a PID that `scan()` lists right now and that is not the
Studio itself: the dashboard can never end a process by name or one it did not show.
"""
from __future__ import annotations

import os
import re
import time
from pathlib import Path

RUNTIMES = {"node.exe", "node", "python.exe", "python", "pythonw.exe", "python3", "bun.exe", "bun",
            "deno.exe", "deno", "workerd.exe", "workerd"}
LAUNCHERS = RUNTIMES | {"cmd.exe"}

_HOME = str(Path.home()).replace("\\", "/").rstrip("/").lower()


def _norm(p: str) -> str:
    return (p or "").replace("\\", "/").rstrip("/")


def _short(folder: str) -> str:
    """C:/Users/Administrator/Desktop/platform -> ~/Desktop/platform."""
    f = _norm(folder)
    if f.lower().startswith(_HOME + "/"):
        return "~" + f[len(_HOME):]
    return f


def _project_of(folder: str, script: str) -> str:
    """The name a person calls the project: the folder that holds package.json or the script."""
    f = _norm(folder)
    s = _norm(script)
    # A script in npx's cache (wrangler, workerd) names a hash, not a project: keep the folder.
    if "/node_modules/" in s.lower() and "/_npx/" not in s.lower() and "/npm-cache/" not in s.lower():
        f = s[: s.lower().index("/node_modules/")]
    parts = [x for x in f.split("/") if x]
    if not parts:
        return "?"
    # A worktree in Temp (kapow-wt/resize) or a `server/` subfolder says more with its parent.
    last = parts[-1]
    if len(parts) >= 2 and (parts[-2].lower().endswith("-wt") or last.lower() in ("server", "web", "site", "game", "dist", "app")):
        return parts[-2] + " / " + last
    return last


_GIT: dict = {}


def git_root(folder: str) -> str:
    """The nearest folder at or above this one that holds .git (a file in a worktree), or ""."""
    f = _norm(folder)
    if not f:
        return ""
    if f in _GIT:
        return _GIT[f]
    out = ""
    cur = Path(f)
    for _ in range(8):
        if (cur / ".git").exists():
            out = _norm(str(cur))
            break
        if cur.parent == cur or _norm(str(cur.parent)).lower() == _HOME:
            break
        cur = cur.parent
    _GIT[f] = out
    return out


def project_name(root: str, folder: str) -> str:
    """The repo's name, and the part inside it when the server runs in a subfolder. Pure.

    ~/Downloads/youtube optimizer/web -> "youtube optimizer / web". A folder named like a build
    output or a temp copy (src-224830361501) says nothing, so it is left out."""
    r, f = _norm(root), _norm(folder)
    parts = [x for x in r.split("/") if x]
    name = parts[-1] if parts else "?"
    if len(parts) >= 2 and parts[-2].lower().endswith("-wt"):        # an agent's worktree copy
        name = parts[-2] + " / " + name
    rel = f[len(r):].strip("/") if f.lower().startswith(r.lower()) else ""
    first = rel.split("/")[0] if rel else ""
    if first and not re.search(r"\d{6,}", first) and first.lower() not in ("dist", "build", "data", "src", "tmp"):
        name += " / " + first
    return name


def classify(cmdline: list, cwd: str, name: str) -> dict:
    """What a dev-server process is, from its command line. Pure.

    Returns {kind, project, folder, script, detail}. `kind` is a short label for the chip:
    Vite, Vite preview, Next, Wrangler, Workerd, Node server, Static files, Python app, Studio."""
    args = [str(a) for a in (cmdline or [])]
    low = [a.replace("\\", "/").lower() for a in args]
    joined = " ".join(low)
    n = (name or "").lower()
    script = ""
    for a, la in zip(args, low):
        if la.endswith((".js", ".mjs", ".cjs", ".ts", ".py")) or la.endswith("/vite") or "/bin/" in la:
            script = a
            break
    mode = ""
    m = re.search(r"--mode[ =](\S+)", joined)
    if m:
        mode = m.group(1)

    kind, detail = "Node server" if n.startswith("node") else "Process", ""
    if "asset_studio.main" in joined:
        kind, detail = "Studio", "the Asset Studio backend"
    elif "asset_studio" in joined:
        kind, detail = "Studio", "a Studio helper"
    elif "workerd" in n:
        kind, detail = "Workerd", "the Cloudflare runtime under wrangler"
    elif "wrangler" in joined:
        kind, detail = "Wrangler", "Cloudflare Workers, local"
    elif "/vite/bin/vite" in joined or re.search(r"(^| )vite( |$)", joined):
        kind = "Vite preview" if " preview" in joined else "Vite"
        detail = ("mode " + mode) if mode else ""
    elif "/next/dist/bin/next" in joined or " next dev" in joined:
        kind = "Next"
    elif "http.server" in joined:
        kind, detail = "Static files", "python -m http.server"
    elif n.startswith("python"):
        kind = "Python app"
        m = re.search(r"-m ([\w.]+)", " ".join(args))
        detail = ("-m " + m.group(1)) if m else (os.path.basename(script) if script else "")
        if re.search(r"serve(_\w+)?\.py", joined):
            kind = "Static files"
    elif n.startswith("node"):
        if re.search(r"serve[-_\w]*\.m?js", joined):
            kind = "Static files"
        detail = os.path.basename(_norm(script)) if script else ""

    # A static server that names its folder on the command line (serve.py <site> 5520).
    folder = _norm(cwd)
    for a in args[1:]:
        na = _norm(a)
        if re.match(r"^[a-zA-Z]:/", na) and not na.lower().endswith((".py", ".js", ".mjs", ".exe")) \
                and "/node_modules/" not in na.lower():
            folder = na
            break
    project = _project_of(folder, script)
    return {"kind": kind, "project": project, "folder": folder, "folder_short": _short(folder),
            "script": script, "detail": detail}


def tree_root(pid: int, by_pid: dict) -> int:
    """Climb the launchers (npx-cli, cmd.exe, a venv stub) that started this server. Pure.

    A parent is climbed only if it is a launcher, holds no port itself, and has this ONE child.
    An agent's bash.exe or the Studio's own python runs many things; a stop must never reach it."""
    kids: dict = {}
    for q in by_pid.values():
        kids[q.get("ppid") or 0] = kids.get(q.get("ppid") or 0, 0) + 1
    seen = {pid}
    cur = by_pid.get(pid)
    while cur is not None:
        ppid = cur.get("ppid") or 0
        par = by_pid.get(ppid)
        if not par or ppid in seen or (par.get("name") or "").lower() not in LAUNCHERS:
            break
        if par.get("listens") or kids.get(ppid, 0) != 1:
            break
        seen.add(ppid)
        pid = ppid
        cur = par
    return pid


def scan() -> list:
    import psutil
    me = os.getpid()
    listen: dict = {}
    try:
        for c in psutil.net_connections(kind="tcp"):
            if c.status == psutil.CONN_LISTEN and c.pid:
                listen.setdefault(c.pid, set()).add((c.laddr.ip, c.laddr.port))
    except Exception:
        pass

    # No create_time here: asking it of all 400 processes took 11.8 s (each protected system
    # process is a slow refusal). Only the few servers are asked, below.
    # Nor `ppid` per process: on Windows each one builds the whole parent map again (29 ms x 420).
    # One map, read once, is 30 ms for the lot.
    try:
        parents = psutil._ppid_map()
    except Exception:
        parents = {}
    by_pid: dict = {}
    for p in psutil.process_iter(["pid", "name"]):
        try:
            by_pid[p.info["pid"]] = {"pid": p.info["pid"], "ppid": parents.get(p.info["pid"], 0),
                                     "name": p.info["name"] or "", "listens": p.info["pid"] in listen}
        except Exception:
            continue
    kids_of: dict = {}
    for q in by_pid.values():
        kids_of.setdefault(q["ppid"], []).append(q["pid"])

    def descendants(pid: int) -> list:
        out, todo, seen = [], [pid], {pid}
        while todo:
            for k in kids_of.get(todo.pop(), []):
                if k not in seen:
                    seen.add(k)
                    out.append(k)
                    todo.append(k)
        return out

    servers: dict = {}
    for pid, socks in listen.items():
        info = by_pid.get(pid)
        if not info or info["name"].lower() not in RUNTIMES:
            continue
        try:
            proc = psutil.Process(pid)
            info["created"] = proc.create_time()
            cmd = proc.cmdline()
            try:
                cwd = proc.cwd()
            except Exception:
                cwd = ""
        except Exception:
            continue
        c = classify(cmd, cwd, info["name"])
        root = tree_root(pid, by_pid)
        ports = sorted({port for _ip, port in socks})
        hosts = {ip for ip, _port in socks}
        rec = servers.get(root)
        if rec:
            rec["ports"] = sorted(set(rec["ports"]) | set(ports))
            continue
        # Memory of the whole tree: the launchers and every child (workerd under wrangler).
        tree = [root] + descendants(root)
        mem = 0
        for t in set(tree):
            try:
                mi = psutil.Process(t).memory_info()
                mem += getattr(mi, "private", 0) or mi.rss
            except Exception:
                continue
        web = ports[0] if ports else 0
        if c["kind"] == "Wrangler":                 # wrangler's own inspector ports are random
            web = next((p for p in ports if p < 49152), web)
        public = any(h in ("0.0.0.0", "::") for h in hosts)
        servers[root] = {
            "pid": root, "server_pid": pid, "name": info["name"], "ports": ports, "port": web,
            "url": ("http://localhost:%d/" % web) if web else "",
            "public": public,
            "started": info["created"], "age_s": max(0, time.time() - info["created"]),
            "mem_mb": round(mem / 2 ** 20), "procs": len(set(tree)),
            "command": " ".join(cmd)[:600],
            "studio": c["kind"] == "Studio" or pid == me or root == me,
            **c,
        }
    # A server started by another server (workerd under wrangler) is one row: its parent's.
    # Never into the Studio: the dev servers it starts for a game are rows of their own.
    owner = {}
    for key, s in servers.items():
        for pid in (key, s["server_pid"]):
            owner[pid] = key
    for key in list(servers):
        s = servers[key]
        cur = by_pid.get(key, {}).get("ppid")
        hops = 0
        while cur and hops < 12:
            host = owner.get(cur)
            if host is not None and host != key and host in servers and not servers[host]["studio"]:
                servers[host]["ports"] = sorted(set(servers[host]["ports"]) | set(s["ports"]))
                del servers[key]
                break
            cur = by_pid.get(cur, {}).get("ppid")
            hops += 1
    for s in servers.values():
        if s["studio"]:
            # The Studio's tree holds every agent it runs; the row shows the backend alone.
            try:
                mi = psutil.Process(s["server_pid"]).memory_info()
                s["mem_mb"] = round((getattr(mi, "private", 0) or mi.rss) / 2 ** 20)
                s["procs"] = 1
            except Exception:
                pass
        root = git_root(s["folder"])
        if root:
            s["project"] = project_name(root, s["folder"])
    out = sorted(servers.values(), key=lambda s: (not s["studio"], -s["mem_mb"]))
    try:
        from . import dev_server
        mine = {int(getattr(r["proc"], "pid", 0) or 0) for r in dev_server._running.values()}
    except Exception:
        mine = set()
    for s in out:
        s["started_by_studio"] = s["pid"] in mine
    return out


def stop(pid: int) -> dict:
    """End one listed server and its tree. Refuses anything `scan()` does not list right now."""
    import psutil
    rows = {s["pid"]: s for s in scan()}
    s = rows.get(int(pid))
    if not s:
        return {"ok": False, "error": "that process is not a listed dev server (it may have stopped)"}
    if s["studio"]:
        return {"ok": False, "error": "the Studio itself is not stopped from here"}
    try:
        root = psutil.Process(s["pid"])
        kids = root.children(recursive=True)
    except psutil.NoSuchProcess:
        return {"ok": True, "ended": 0}
    ended = 0
    for k in reversed(kids):
        try:
            k.kill()
            ended += 1
        except Exception:
            pass
    try:
        root.kill()
        ended += 1
    except Exception:
        pass
    psutil.wait_procs(kids + [root], timeout=3)
    return {"ok": True, "ended": ended, "freed_mb": s["mem_mb"], "project": s["project"], "port": s["port"]}
