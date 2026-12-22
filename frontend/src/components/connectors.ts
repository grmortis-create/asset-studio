import { create } from "zustand";
import { api } from "../api/client";
import type { McpServerRow } from "../types";

// The connectors (MCP servers) of each project, shared by everything that shows them: the panel,
// the plug in the message box, and the "/" menu. One list, so a switch moves in all three at once.

type Answer = Awaited<ReturnType<typeof api.mcpServers>>;
export interface ProjectConnectors { rows?: McpServerRow[]; builtIn: McpServerRow[]; checkedAt: number; error: string }
const EMPTY: ProjectConnectors = { builtIn: [], checkedAt: 0, error: "" };

export const useConnectors = create<{
  by: Record<string, ProjectConnectors>;
  checking: boolean;
  /** the project whose panel is open, and its name for the title */
  open: { id: string; name: string } | null;
}>(() => ({ by: {}, checking: false, open: null }));

const put = (id: string, patch: Partial<ProjectConnectors>) =>
  useConnectors.setState((s) => ({ by: { ...s.by, [id]: { ...(s.by[id] || EMPTY), ...patch } } }));

async function take(id: string, ask: () => Promise<Answer>): Promise<boolean> {
  try {
    const r = await ask();
    put(id, { error: r.error || "", ...(r.servers ? { rows: r.servers, builtIn: r.built_in || [], checkedAt: r.checked_at || 0 } : {}) });
    return r.ok && !r.error;
  } catch (e) { put(id, { error: (e as Error).message }); return false; }
}

export const loadConnectors = (id: string) => take(id, () => api.mcpServers(id));
export const switchConnector = (id: string, name: string, on: boolean) => take(id, () => api.mcpServerSwitch(id, name, on));
export async function checkConnectors(id: string) {
  if (useConnectors.getState().checking) return;
  useConnectors.setState({ checking: true });
  try { await take(id, () => api.mcpServersCheck(id)); } finally { useConnectors.setState({ checking: false }); }
}

/** Older than this, the states are asked again when the panel opens. */
const STALE_S = 600;
export function openConnectors(id: string, name = "") {
  useConnectors.setState({ open: { id, name } });
  void loadConnectors(id).then(() => {
    const at = useConnectors.getState().by[id]?.checkedAt || 0;
    if (Date.now() / 1000 - at > STALE_S) void checkConnectors(id);
  });
}
export const closeConnectors = () => useConnectors.setState({ open: null });

/** "claude.ai Google Docs" -> "Google Docs"; "vids" -> "Vids" */
export function connectorTitle(name: string): string {
  const t = name.replace(/^claude\.ai /, "");
  return t ? t[0].toUpperCase() + t.slice(1) : name;
}
/** The word behind the slash: "claude.ai Google Docs" -> "google-docs" */
export const connectorSlug = (name: string) =>
  name.replace(/^claude\.ai /, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** The connectors a "/" query points at. "/mcp" lists them all; an empty "/" lists none, because the
 *  menu is short and the skills need the room. */
export function connectorHits(rows: McpServerRow[] | undefined, query: string): McpServerRow[] {
  const q = query.toLowerCase();
  if (!rows || !q) return [];
  if ("mcp".startsWith(q) || "connectors".startsWith(q) && q.length > 2) return q.length > 1 ? rows : [];
  return rows.filter((r) => connectorSlug(r.name).split("-").some((_, i, all) => all.slice(i).join("-").startsWith(q)));
}

export type StateTone = "ok" | "warn" | "bad" | "quiet";
/** One connector's state in words. */
export function connectorState(r: McpServerRow): { text: string; tone: StateTone } {
  const n = r.tools?.length || 0;
  switch (r.status) {
    case "connected": return { text: `Ready · ${n} tool${n === 1 ? "" : "s"}`, tone: "ok" };
    case "needs-auth": return { text: "Needs sign-in", tone: "warn" };
    case "pending": return { text: "Slow to connect", tone: "warn" };
    case "failed": return { text: "Does not start", tone: "bad" };
    case "disabled": return { text: "Off in Claude Code", tone: "quiet" };
    case "missing": return { text: "Not connected any more", tone: "bad" };
    default: return { text: "Not checked yet", tone: "quiet" };
  }
}

/** What a person has at hand, as the one-server JSON the installer takes: that JSON itself, a web
 *  address, a command, or a `claude mcp add` line. Throws a sentence that says what is missing. */
export function toServerJson(text: string): string {
  const t = text.trim();
  if (!t) throw new Error("Paste an address, a command or JSON.");
  if (t.startsWith("{")) {
    let d: any;
    try { d = JSON.parse(t); } catch { throw new Error("This JSON is not complete."); }
    if (d.mcpServers) return t;
    const names = Object.keys(d);
    if (names.length === 1 && d[names[0]] && typeof d[names[0]] === "object") return JSON.stringify({ mcpServers: d });
    throw new Error("The JSON needs a name: {\"my-server\": {\"command\": …}}.");
  }
  const one = (name: string, server: object) =>
    JSON.stringify({ mcpServers: { [name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "server"]: server } });
  const web = (url: string, name?: string) => {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error("This web address is not complete."); }
    return one(name || u.hostname.split(".").filter((p) => !["www", "mcp", "api", "com", "dev", "ai", "io", "app", "net", "org", "co"].includes(p))[0]
      || u.hostname, { type: "http", url: u.href });
  };
  if (/^https?:\/\//i.test(t)) return web(t);
  let words = (t.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
  let name: string | undefined;
  const env: Record<string, string> = {};
  if (/^claude\s+mcp\s+add\s/i.test(t)) {
    const rest: string[] = [];
    words = words.slice(3);
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w === "--") { rest.push(...words.slice(i + 1)); break; }
      if (rest.length > 1) { rest.push(w); continue; }
      if (/^(-t|--transport|-s|--scope)$/.test(w)) { i++; continue; }
      if (/^(-e|--env)$/.test(w)) { const [k, ...v] = (words[++i] || "").split("="); env[k] = v.join("="); continue; }
      if (/^(-H|--header)$/.test(w)) throw new Error("A server with a header (key) has to be added in the terminal, with this same line.");
      rest.push(w);
    }
    name = rest.shift();
    words = rest;
    if (!name || !words.length) throw new Error("This line needs a name and a command or an address.");
    if (/^https?:\/\//i.test(words[0])) return web(words[0], name);
  }
  // `npx -y @scope/server-github@latest` is called "github"
  const pkg = words.slice(1).find((w) => !w.startsWith("-") && !/^(run|exec|dlx|x)$/.test(w)) || words[0];
  const guess = (pkg.split(/[\\/]/).pop() || pkg).replace(/(.)@.*$/, "$1").replace(/\.(exe|cmd|js|py|mjs)$/i, "")
    .replace(/^(mcp-server|server|mcp)-|-(mcp-server|mcp|server)$/gi, "");
  return one(name || guess, { command: words[0], args: words.slice(1), ...(Object.keys(env).length ? { env } : {}) });
}
