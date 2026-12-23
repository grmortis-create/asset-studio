import type { LiveWork } from "../types";

/** The order agents are listed in, everywhere the Explorer lists them. */
const PRIORITY: Record<string, number> = { claude: 0, codex: 1, deepseek: 2, river: 3 };
export const agentRank = (id: string) => PRIORITY[id] ?? 4;

/** A job that an agent gave to another provider: a small icon in that agent's row. */
export interface Helper {
  /** the id its pane opens with; "" from an older agent worker */
  id: string; agent: string; model?: string; effort?: string; task?: string; elapsed?: number;
  /** whose job it is, and the conversation it belongs to */
  owner: string; feed: string;
}

/** The running jobs of each folder, by folder id. */
export function helpersOf(feeds: Record<string, { root: string; agent: string; jobs?: Omit<Helper, "owner" | "feed">[] }> = {}) {
  const out: Record<string, Helper[]> = {};
  for (const [feed, f] of Object.entries(feeds))
    for (const job of f.jobs || []) (out[f.root] ||= []).push({ ...job, owner: f.agent, feed });
  return out;
}

/** Every agent at work in each folder, by folder id.
 *
 *  The backend's `agents` map names ONE agent per folder, so with Claude and Codex both running
 *  only the last one counted was drawn. `work` and `agent_feeds` hold one entry per agent, under
 *  the plain folder id for Claude and "<agent>--<folder>" for the rest. `agents` is only the
 *  fallback, for a folder that is busy with no entry of its own. */
export function busyAgentsOf(r: {
  statuses?: Record<string, boolean>;
  agents?: Record<string, string>;
  work?: Record<string, Pick<LiveWork, "agent">>;
  agent_feeds?: Record<string, { root: string; agent: string }>;
}): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (root: string, agent: string) => {
    const list = (out[root] ||= []);
    if (!list.includes(agent)) list.push(agent);
  };
  for (const [id, w] of Object.entries(r.work || {})) {
    const prefix = `${w.agent}--`;
    add(id.startsWith(prefix) ? id.slice(prefix.length) : id, w.agent);
  }
  // The jobs an agent gave to another provider are not chats of their own: see helpersOf.
  for (const f of Object.values(r.agent_feeds || {})) add(f.root, f.agent);
  for (const [root, agent] of Object.entries(r.agents || {}))
    if (r.statuses?.[root] && !out[root]) add(root, agent);
  for (const list of Object.values(out)) list.sort((a, b) => agentRank(a) - agentRank(b) || a.localeCompare(b));
  return out;
}
