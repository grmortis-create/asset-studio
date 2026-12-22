import type { LiveWork } from "../types";

/** The order agents are listed in, everywhere the Explorer lists them. */
const PRIORITY: Record<string, number> = { claude: 0, codex: 1, deepseek: 2, river: 3 };
export const agentRank = (id: string) => PRIORITY[id] ?? 4;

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
  agent_feeds?: Record<string, { root: string; agent: string; providers?: string[] }>;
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
  for (const f of Object.values(r.agent_feeds || {})) {
    add(f.root, f.agent);
    for (const provider of f.providers || []) add(f.root, provider);
  }
  for (const [root, agent] of Object.entries(r.agents || {}))
    if (r.statuses?.[root] && !out[root]) add(root, agent);
  for (const list of Object.values(out)) list.sort((a, b) => agentRank(a) - agentRank(b) || a.localeCompare(b));
  return out;
}
