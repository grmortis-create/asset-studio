import type { AgentInfo } from "../types";

type Agent = Pick<AgentInfo, "id" | "name" | "note" | "custom" | "streams">;
export type AskPane = { type: "live" | "new" } | { type: "session"; id: string };

export function askTarget(input: string, agents: Agent[], current: string) {
  if (!/^\/ask(?:\s|$)/i.test(input)) return null;
  const match = input.match(/^\/ask\s+(\S+)\s+([\s\S]+)$/i);
  if (!match) throw Error("Use /ask codex <message>, /ask claude <message> or /ask deepseek <message>.");
  const key = match[1].toLowerCase();
  const aliases: Record<string, string> = { opus: "claude", sonnet: "claude", gpt: "codex", openai: "codex" };
  const id = Object.prototype.hasOwnProperty.call(aliases, key) ? aliases[key] : key;
  const candidates = agents.filter(a => a.streams && (a.custom || ["claude","codex","kimi","qwen","deepseek"].includes(a.id)));
  const exact = candidates.find(a => a.id.toLowerCase() === id);
  const hits = exact ? [exact] : candidates.filter(a => a.name.toLowerCase() === id ||
    (id === "deepseek" && a.custom && /^deepseek/i.test(a.note)));
  if (hits.length !== 1) throw Error(hits.length ? "Several providers match. Use /ask with the provider ID." : "Choose a Studio chat agent after /ask.");
  if (hits[0].id === current) throw Error("You’re already in this agent’s chat. Send the message without /ask.");
  return { agent: hits[0], message: match[2].trim() };
}

export function askSession(panes: AskPane[]) {
  if (panes.some(p => p.type === "new")) throw Error("Select an existing conversation in the receiving pane first.");
  const ids = new Set(panes.map(p => p.type === "session" ? p.id : ""));
  if (ids.size > 1) throw Error("Several conversations are open for that agent. Send in the intended pane.");
  return [...ids][0] || "";
}
