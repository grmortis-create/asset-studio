"""Every message the user wrote in ONE conversation, for the Prompt History panel.

The panel used to ask the chat feed for its last 2000 lines and pick the user rows out of them. The
feed reads only the newest megabytes of a transcript, so a long conversation lost nearly all of its
history: 620 prompts in the file, 30 in the list. This reads the whole transcript once, remembers
where it stopped, and after that reads only what was added.

Nothing here decides which conversation is meant: the caller passes the chat's feed id
("codex--<project>", "river--<project>", or the bare project id for Claude) and its session.
"""
from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from pathlib import Path

from .config import DATA_DIR

_DIR = DATA_DIR / "cache" / "prompts"
_VERSION = 1
_EDGE = 64                      # bytes before the stop mark, kept to prove it is still the same file
_SAVE_AFTER = 32 * 1024 * 1024  # a read this large is worth keeping for the next start
_HEAD = 600                     # characters of a prompt in the list; the rest comes on request
_ANSWER_HEAD = 400
_KEEP = 24                      # conversations held in memory

# Rows a program wrote in the user's name.
_NOT_MINE = re.compile(
    r"\s*(?:<(?:task-notification|system-reminder|local-command|command-name|command-message|command-args"
    r"|agent-message|cross-session-message|bash-input|bash-stdout|bash-stderr)\b"
    r"|Caveat:|\[SYSTEM|\[Image: original |\[Request interrupted"
    r"|This session is being continued from a previous conversation"
    r"|Another Claude session sent a message)", re.I)
# What the Studio adds after the user's own words. Same split as SessionFeed.tsx.
_ADDED = re.compile(r"\[Asset Studio (?:shared project context|manual asset review|delegation)\]")


def is_mine(text: str) -> bool:
    return bool((text or "").strip()) and not _NOT_MINE.match(text)


def own_words(text: str) -> str:
    """The message as the user typed it: no steering label in front, no Studio note behind."""
    from .cc_session import BTW_PREFIX, STEER_PREFIX
    t = _ADDED.split(text or "", maxsplit=1)[0].strip()
    if t.startswith((STEER_PREFIX, BTW_PREFIX)):
        _, gap, rest = t.partition("\n\n")
        t = rest if gap else t
    return re.sub(r"^/btw\b[ \t]*", "", t, flags=re.I).strip()


def queued_text(entry: dict) -> str:
    """A message sent while the agent was working, or ''.

    The CLI records it as an `attachment`, not as a `user` row. An `origin` means another agent sent
    it; the user's own messages have none.
    """
    att = entry.get("attachment")
    if not isinstance(att, dict) or att.get("type") != "queued_command":
        return ""
    if att.get("commandMode") != "prompt" or att.get("origin") or att.get("isMeta") or entry.get("isMeta"):
        return ""
    text = _text(att.get("prompt"))
    return text if is_mine(text) else ""


def _text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(b["text"] for b in content
                         if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str))
    return ""


# ---------------------------------------------------------------------------
# Claude Code transcripts (Claude, and every engine that writes the same format)
# ---------------------------------------------------------------------------
class _Index:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.Lock()
        self.at = 0
        self.edge = b""
        self.rows: list[dict] = []      # {id, at, off, len, text, steer, btw, a_off, a_len}
        self.saved_at = 0
        self.used = time.time()
        self._load()

    def _file(self) -> Path:
        return _DIR / (hashlib.sha1(str(self.path).lower().encode("utf-8", "replace")).hexdigest()[:20] + ".json")

    def _load(self) -> None:
        try:
            d = json.loads(self._file().read_text(encoding="utf-8"))
            if d.get("v") != _VERSION or d.get("path") != str(self.path):
                return
            self.at, self.edge, self.rows = int(d["at"]), bytes.fromhex(d["edge"]), list(d["rows"])
            self.saved_at = self.at
        except (OSError, ValueError, KeyError, TypeError):
            self.at, self.edge, self.rows = 0, b"", []

    def _save(self) -> None:
        try:
            _DIR.mkdir(parents=True, exist_ok=True)
            tmp = self._file().with_suffix(".tmp")
            tmp.write_text(json.dumps({"v": _VERSION, "path": str(self.path), "at": self.at,
                                       "edge": self.edge.hex(), "rows": self.rows}), encoding="utf-8")
            tmp.replace(self._file())
            self.saved_at = self.at
        except OSError:
            pass

    def update(self) -> None:
        """Read what was added since the last look. Call with the lock held."""
        self.used = time.time()
        size = self.path.stat().st_size
        with open(self.path, "rb") as fh:
            if self.at:
                same = size >= self.at
                if same:
                    fh.seek(self.at - len(self.edge))
                    same = fh.read(len(self.edge)) == self.edge
                if not same:            # rewound or replaced: what we remember is another history
                    self.at, self.edge, self.rows, self.saved_at = 0, b"", [], 0
            if size <= self.at:
                return
            fh.seek(self.at)
            pos, last = self.at, b""
            while True:
                raw = fh.readline()
                if not raw.endswith(b"\n"):     # the end, or a line still being written
                    break
                self._take(raw, pos)
                pos += len(raw)
                last = raw if len(raw) >= _EDGE else (last + raw)[-_EDGE:]
            if pos > self.at:
                self.at, self.edge = pos, last[-_EDGE:]
        if self.at - self.saved_at > _SAVE_AFTER:
            self._save()

    def _take(self, raw: bytes, off: int) -> None:
        # Cheap byte tests first: most of a transcript is tool output. A quote inside a message is
        # escaped (\"), so these exact bytes are always structure and never something the user typed.
        if b'"type":"assistant"' in raw:
            if b'"type":"text"' in raw and b'"isSidechain":true' not in raw:
                row = next((r for r in reversed(self.rows) if not r.get("btw")), None)   # a side-note has no answer of its own
                if row:
                    row["a_off"], row["a_len"] = off, len(raw)
                    row.pop("answer", None)
            return
        queued = b'"queued_command"' in raw
        if not queued and (b'"type":"user"' not in raw or b'"type":"tool_result"' in raw):
            if b"additionalContext" not in raw or b'"type":"attachment"' not in raw:
                return
        try:
            o = json.loads(raw)
        except ValueError:
            return
        if not isinstance(o, dict) or o.get("isSidechain") or o.get("isMeta") or o.get("isCompactSummary"):
            return
        text, extra = "", {}
        if o.get("type") == "user":
            text = _text((o.get("message") or {}).get("content"))
            origin = o.get("origin")
            if isinstance(origin, dict) and origin.get("kind") not in (None, "", "human"):
                return
        elif o.get("type") == "attachment":
            text = queued_text(o)
            if text:
                extra = {"steer": True}
            else:
                from .mission import _btw_from_hook
                text = _btw_from_hook(o)
                extra = {"btw": True}
        if not is_mine(text):
            return
        words = own_words(text)
        if not words:
            return
        from .mission import _iso_epoch
        self.rows.append({"id": str(o.get("uuid") or off), "at": _iso_epoch(o.get("timestamp") or ""),
                          "off": off, "len": len(raw), "text": words[:_HEAD],
                          **({"more": True} if len(words) > _HEAD else {}), **extra})

    def _entry(self, off: int, n: int) -> dict:
        try:
            with open(self.path, "rb") as fh:
                fh.seek(off)
                o = json.loads(fh.read(n))
            return o if isinstance(o, dict) else {}
        except (OSError, ValueError):
            return {}

    def answer(self, row: dict) -> str:
        return _text((self._entry(row["a_off"], row["a_len"]).get("message") or {}).get("content")) if row.get("a_len") else ""

    def prompt(self, row: dict) -> str:
        o = self._entry(row["off"], row["len"])
        if o.get("type") == "user":
            return own_words(_text((o.get("message") or {}).get("content")))
        return own_words(queued_text(o)) or row["text"]

    def listing(self) -> list[dict]:
        from .mission import _clean_md
        out = []
        for r in self.rows:
            if r.get("a_len") and "answer" not in r:
                r["answer"] = _clean_md(self.answer(r))[:_ANSWER_HEAD]
            out.append({k: r[k] for k in ("id", "at", "text", "more", "steer", "btw", "answer") if k in r})
        return out


_INDEX: dict[str, _Index] = {}
_GUARD = threading.Lock()


def _index(path: Path) -> _Index:
    with _GUARD:
        ix = _INDEX.get(str(path))
        if ix is None:
            ix = _INDEX[str(path)] = _Index(path)
            if len(_INDEX) > _KEEP:
                oldest = min((k for k in _INDEX if k != str(path)), key=lambda k: _INDEX[k].used)
                _INDEX.pop(oldest, None)
        return ix


def _transcript(project_id: str, session: str) -> "Path | None":
    """The file the chat itself shows. An unknown session is an empty list, never another chat's."""
    from . import mission
    root, pdir, _ = mission.project_dir(project_id)
    try:
        pdir = pdir.resolve()
        if root.resolve() not in pdir.parents or not pdir.is_dir():
            return None
    except OSError:
        return None
    if session:
        f = pdir / f"{Path(session).name}.jsonl"
        return f if f.is_file() else None
    return mission.active_transcript(project_id, list(pdir.glob("*.jsonl")))


# ---------------------------------------------------------------------------
# GPT conversations: the Studio's own log, small enough to draw whole
# ---------------------------------------------------------------------------
_GPT: dict[str, tuple] = {}


def _gpt(project_id: str, session: str) -> tuple[str, str, list[dict]]:
    from . import codex_app
    pid = codex_app.bare(project_id)
    tid = codex_app._active_thread(pid, session)
    if not tid:
        return "", "0", []
    try:
        st = codex_app._log_path(tid).stat()
        rev = f"{st.st_mtime_ns}-{st.st_size}"
    except OSError:
        return tid, "0", []
    hit = _GPT.get(tid)
    if hit and hit[0] == rev:
        return tid, rev, hit[1]
    rows: list[dict] = []
    for i, e in enumerate(codex_app.events_for(tid, pid, "")):
        text = str(e.get("text") or "")
        if e.get("kind") == "user" and is_mine(text) and own_words(text):
            rows.append({"id": f"{e.get('at') or i}", "at": float(e.get("at") or 0), "full": own_words(text),
                         "key": _ADDED.split(text, maxsplit=1)[0].rstrip()[:240],
                         **({"steer": True} if e.get("btw") else {})})
        elif e.get("kind") == "text" and text.strip() and rows:
            rows[-1]["full_answer"] = text
    if len(_GPT) >= _KEEP:
        _GPT.pop(next(iter(_GPT)), None)
    _GPT[tid] = (rev, rows)
    return tid, rev, rows


# ---------------------------------------------------------------------------
def listing(project_id: str, session: str = "", known: str = "") -> dict:
    """The prompts of one conversation, oldest first. `known` = the `rev` the page already has; when
    nothing changed the answer says so and carries no rows."""
    if project_id.startswith("codex--"):
        tid, rev, rows = _gpt(project_id, session)
        rev = f"{tid}:{rev}"
        if known and known == rev:
            return {"session": tid, "rev": rev, "same": True, "btw_pending": ""}
        return {"session": tid, "rev": rev, "btw_pending": "", "prompts": [
            {**{k: r[k] for k in ("id", "at", "key", "steer") if k in r}, "text": r["full"][:_HEAD],
             **({"more": True} if len(r["full"]) > _HEAD else {}),
             **({"answer": r["full_answer"][:_ANSWER_HEAD]} if r.get("full_answer") else {})} for r in rows]}

    pending = ""
    if not session:
        try:
            from . import cc_session
            note = cc_session._btw_note_file(project_id)
            pending = note.read_text(encoding="utf-8").strip() if note.exists() else ""
        except (OSError, ValueError):
            pending = ""
    path = _transcript(project_id, session)
    if path is None:
        return {"session": "", "rev": "0", "prompts": [], "btw_pending": pending}
    ix = _index(path)
    with ix.lock:
        ix.update()
        last = ix.rows[-1] if ix.rows else {}
        rev = f"{path.stem}:{len(ix.rows)}:{last.get('id', '')}:{max((r.get('a_off', 0) for r in ix.rows[-20:]), default=0)}"
        if known and known == rev:
            return {"session": path.stem, "rev": rev, "same": True, "btw_pending": pending}
        return {"session": path.stem, "rev": rev, "prompts": ix.listing(), "btw_pending": pending}


def full(project_id: str, session: str, prompt_id: str) -> dict:
    """One prompt and its answer, whole."""
    if project_id.startswith("codex--"):
        for r in _gpt(project_id, session)[2]:
            if r["id"] == prompt_id:
                return {"ok": True, "text": r["full"], "answer": r.get("full_answer") or ""}
        return {"ok": False, "error": "This prompt is no longer in the conversation."}
    path = _transcript(project_id, session)
    if path is not None:
        from .mission import _clean_md
        ix = _index(path)
        with ix.lock:
            ix.update()
            for r in ix.rows:
                if r["id"] == prompt_id:
                    return {"ok": True, "text": ix.prompt(r), "answer": _clean_md(ix.answer(r), cap=60000)}
    return {"ok": False, "error": "This prompt is no longer in the conversation."}
