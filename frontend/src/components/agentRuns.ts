// The jobs a chat gave to other agents: what the small box in the chat shows, and an answer in
// JSON turned into text that a person can read. Pure, so tests/agentruns.test.ts can hold it.
import type { TeamReply } from "../types";

export const ROWS = 3;

export const agentName = (id: string): string =>
  ({ claude: "Claude", codex: "GPT", river: "DeepSeek", deepseek: "DeepSeek" } as Record<string, string>)[id] || id;

export type Job = { id: string; peer: TeamReply };

/** The rows of one box: what works now first, then the newest. `hidden` = how many wait behind "Show all". */
export function boxRows(jobs: Job[], all: boolean): { rows: Job[]; hidden: number; running: number } {
  const sorted = [...jobs].sort((a, b) => Number(b.peer.running) - Number(a.peer.running) || b.peer.ts - a.peer.ts);
  return { rows: all ? sorted : sorted.slice(0, ROWS), hidden: Math.max(0, sorted.length - ROWS),
    running: jobs.filter((j) => j.peer.running).length };
}

const label = (key: string) => {
  const s = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const empty = (v: unknown) => v == null || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length);
/** `age > 15 && cap < 90` is a rule, not a sentence. */
const isCode = (s: string) => !s.includes("`") && !s.includes("\n") && /&&|\|\||[<>=!]=|\w\s[<>=]\s-?[\w(]/.test(s);
const scalar = (v: unknown) => typeof v !== "string" ? "`" + String(v) + "`" : isCode(v) ? "`" + v + "`" : v;

/** "Plans" is the list; one of them is a "Plan". */
const one = (key: string) => label(key).replace(/([^s])s$/, "$1");

function lines(value: Record<string, unknown>, out: string[], top = false) {
  let list: string[] = [];
  const flush = () => { if (list.length) out.push(list.join("\n")); list = []; };
  for (const [key, v] of Object.entries(value)) {
    if (empty(v)) continue;
    if (Array.isArray(v) && v.some(isObj)) {
      flush();
      v.forEach((item, i) => {
        out.push(`**${one(key)} ${i + 1} of ${v.length}**`);
        if (isObj(item)) lines(item, out); else out.push(scalar(item));
      });
    } else if (Array.isArray(v)) {
      list.push(`- **${label(key)}:** ${v.map((x) => scalar(Array.isArray(x) ? JSON.stringify(x) : x)).join(", ")}`);
    } else if (isObj(v)) {
      flush();
      out.push(`**${label(key)}**`);
      lines(v, out);
    } else if (typeof v === "string" && !isCode(v) && (v.includes("\n") || (top && v.length > 90))) {
      flush();
      out.push(`**${label(key)}**`, v);
    } else list.push(`- **${label(key)}:** ${scalar(v)}`);
  }
  flush();
}

/** An answer that is one JSON object or list, as Markdown. "" when it is anything else. */
export function readableJson(text: string): string {
  const body = (text || "").trim().replace(/^```\w*\s*|\s*```$/g, "");
  if (!/^[{[]/.test(body)) return "";
  let value: unknown;
  try { value = JSON.parse(body); } catch { return ""; }
  if (Array.isArray(value)) value = value.some(isObj) ? { item: value } : null;
  if (!isObj(value)) return "";
  const out: string[] = [];
  lines(value, out, true);
  return out.join("\n\n");
}
