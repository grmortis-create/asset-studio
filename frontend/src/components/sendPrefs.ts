// THE CHAT BOX'S SEND SETTINGS, READ ONE WAY EVERYWHERE.
//
// The chat box keeps model, effort and approval mode per FOLDER and per agent
// (`cc-model:<folder>:<agent>`), and effort per MODEL as well (`cc-effort:<folder>:<agent>:<model>`).
// The agent-wide key (`cc-model-claude`) is only the default for a folder nobody has set up, and it
// holds whatever was picked last in ANY folder. Every other sender used to read that agent-wide key:
// an edit-and-resend in a folder pinned to Opus 5 went out as Opus 5.5 because Opus 5.5 had been
// picked last in another folder, and the header said "high" above a chat box set to max.
// A wrong value is not a one-off either. A send whose model, effort, mode or fork differs from the
// running session's RESTARTS that session with them (cc_session._send_streaming, `want_sig`), so it
// stays wrong until the next send from the chat box puts it back.
//
// ONE FOLDER, TWO IDS. The Workspace lower-cases the drive letter (workspace._claude_id);
// Mission Control lists ~/.claude/projects the way the CLI named them, often "C--Users-…". Both are
// the same folder, so a reader that finds nothing under one id tries the other before it falls back
// to the agent-wide default. Writes stay on the id the caller has.

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

const store = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);

export const agentKey = (pid: string) => `cc-agent:${pid}`;
export const prefKey = (kind: string, pid: string, a: string) => `cc-${kind}:${pid}:${a}`;
export const effortKey = (pid: string, a: string, m: string) => `cc-effort:${pid}:${a}:${m || "default"}`;
// Codex's "full" is full access with no sandbox: on Windows its sandboxed modes block or ask about
// every command until Codex's own sandbox is set up, so the mode that works on every PC is the default.
export const modeFallback = (a: string) => (a === "codex" ? "full" : "acceptEdits");

/** The ids one folder can be stored under: this one first, then the same id with the drive
 *  letter's case flipped. Anything that is not a drive-letter id has only itself. */
export function folderIds(pid: string): string[] {
  if (!pid) return [];
  const m = /^([A-Za-z])--/.exec(pid);
  if (!m) return [pid];
  const d = m[1];
  return [pid, (d === d.toLowerCase() ? d.toUpperCase() : d.toLowerCase()) + pid.slice(1)];
}

// An empty string counts as unset, as it always has in the chat box (`||`, not `??`).
function first(r: Reader, keys: string[]): string | null {
  for (const k of keys) {
    const v = r.getItem(k);
    if (v) return v;
  }
  return null;
}

/** A per-folder choice: this folder's own pin, else this agent's default everywhere, else `fb`. */
export function readPref(kind: string, pid: string, a: string, fb: string, r: Reader | null = store()): string {
  if (!r) return fb;
  return first(r, folderIds(pid).map((id) => prefKey(kind, id, a))) || r.getItem(`cc-${kind}-${a}`) || fb;
}

/** The effort the chat box sends with model `m`: that model's own level in this folder first.
 *  The right effort belongs to the model (see ChatComposer), so the folder's last effort is only
 *  the fallback for a model that has none of its own yet. */
export function readEffort(pid: string, a: string, m: string, r: Reader | null = store()): string {
  if (!r) return "default";
  return first(r, folderIds(pid).map((id) => effortKey(id, a, m))) || readPref("effort", pid, a, "default", r);
}

/** The agent this folder's own pin names, or "" when the folder has none. */
export function pinnedAgent(pid: string, r: Reader | null = store()): string {
  if (!r) return "";
  return first(r, folderIds(pid).map(agentKey)) || "";
}

// WHICH AGENT A FOLDER OPENS ON.
//
// The pin used to win for ever. It records what was picked, not what ran: Claude worked in a folder
// from another pane, a schedule or an earlier day, the pin still said Codex, and a click on the folder
// showed an idle Codex chat while Claude typed out of sight. So opening a folder asks what happened
// there. The pin is still what the chat box uses while you stay.
const PICK_HOLDS_MS = 30 * 60_000;
const pickedKey = (pid: string) => `cc-agent-at:${pid}`;

/** The user chose this folder's agent by hand just now (a menu, a drag), as opposed to the app. */
export function notePick(pid: string, w: Writer | null = store(), now = Date.now()) {
  if (w && pid) w.setItem(pickedKey(pid), String(now));
}

/** When that was (ms), 0 for never. */
export function pickedAt(pid: string, r: Reader | null = store()): number {
  return Number(r && first(r, folderIds(pid).map(pickedKey))) || 0;
}

/** 1. The agent at work there now. With several at work the pinned one, else the latest to start.
 *  2. An agent picked by hand after the last work there, for half an hour: you choose one, look
 *     something up in another folder, come back, and your choice is still there.
 *  3. The agent that worked there last.
 *  A terminal pin ("term:…") is a screen the user opened, so it stays until they close it. */
export function agentToShow(pid: string, seen: { agent: string; at: number; working?: string[] },
                            known: (a: string) => boolean = () => true,
                            r: Reader | null = store(), now = Date.now()): string {
  const pin = pinnedAgent(pid, r);
  if (pin.startsWith("term:")) return pin;
  const working = (seen.working || []).filter(known);
  if (working.length) return working.includes(pin) ? pin : working[0];
  const picked = pickedAt(pid, r);
  if (pin && picked > seen.at * 1000 && now - picked < PICK_HOLDS_MS) return pin;
  return seen.agent && known(seen.agent) ? seen.agent : pin;
}

/** The agent the chat box in this folder talks to: the folder's pin, else the last one picked. */
export function folderAgent(pid: string, r: Reader | null = store()): string {
  if (!r) return "claude";
  return pinnedAgent(pid, r) || r.getItem("cc-agent") || "claude";
}

/** Fired after the chat box writes a choice, so a reader on the same page (the header's model
 *  badge) shows it at once. localStorage's own "storage" event only reaches OTHER windows. */
export const PREFS_EVENT = "cc-prefs-change";
const changed = () => {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function")
    window.dispatchEvent(new Event(PREFS_EVENT));
};

export function writePref(kind: string, pid: string, a: string, v: string, w: Writer | null = store()) {
  if (!w) return;
  w.setItem(`cc-${kind}-${a}`, v);              // this agent's default everywhere
  if (pid) w.setItem(prefKey(kind, pid, a), v); // and pinned to this folder
  changed();
}

export function writeEffort(pid: string, a: string, m: string, v: string, w: Writer | null = store()) {
  if (!w) return;
  writePref("effort", pid, a, v, w);                 // the agent-wide fallback
  if (pid) w.setItem(effortKey(pid, a, m), v);       // and this model's own level
  changed();
}

export type SendSettings = {
  model: string; effort: string; permission_mode: string; fork: boolean; thinking: boolean;
};

/** What the chat box in this folder would send with `agent`, right now. Every sender that is not
 *  the chat box itself (edit-and-resend, answering a question, /compact, a quick reply, the
 *  terminal) must send exactly this, or it runs the wrong model and restarts the session. */
export function sendSettings(pid: string, agent: string, r: Reader | null = store()): SendSettings {
  const model = readPref("model", pid, agent, "default", r);
  return {
    model,
    effort: readEffort(pid, agent, model, r),
    permission_mode: readPref("mode", pid, agent, modeFallback(agent), r),
    fork: r?.getItem("cc-fork") === "1",
    thinking: r?.getItem("cc-thinking") === "1",
  };
}

/** Whose settings a feed's conversation runs on. An alternate engine's feed is
 *  "<engine>--<folder>" (Workspace altFeedPrefix) and runs on that engine's settings; any other
 *  feed is the folder's Claude Code conversation — also when the chat box is set to Codex or a
 *  terminal, which do not write into that conversation. */
export function feedAgent(feedId: string, folderId: string): string {
  if (folderId && feedId.length > folderId.length + 2 && feedId.endsWith("--" + folderId))
    return feedId.slice(0, feedId.length - folderId.length - 2);
  return "claude";
}
