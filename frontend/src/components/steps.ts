// The compact chat's step box: which rows fold into it, and which output belongs to which step.
// Pure, so tests/steps.test.ts can hold it to the shapes real Claude, Codex and DeepSeek feeds have.
import type { FeedEvent } from "../types";

/** A row that the compact layout folds into the step box. */
export function isStep(e: FeedEvent): boolean {
  if (e.kind === "tool") return e.tool !== "ImageGen";
  if (e.kind === "agent") return !!e.agent;
  return e.kind === "result" || e.kind === "thinking" || e.kind === "graph";
}

export type StepItem = { e: FeedEvent; result?: FeedEvent };

/** Each tool with its output.
 *
 *  A result carries no tool id, so the order decides. A block of N results belongs to the LAST N
 *  tools before it, in order. Two shapes make that the rule, both read off real feeds:
 *    - Claude calls tools side by side and answers in order: `T:A T:B r r` → A, B.
 *    - Codex and DeepSeek record no output for a Read: `T:Read T:Bash r` → the output is the
 *      shell's. Giving it to the oldest open tool put a shell's output under the Read.
 *  More results than open tools: the extra ones keep a row of their own. */
export function pairSteps(steps: FeedEvent[]): StepItem[] {
  const items: StepItem[] = [];
  let open: StepItem[] = [];      // tools since the last block of results
  let block: FeedEvent[] = [];    // the results in a row, not yet given out
  const settle = () => {
    if (!block.length) return;
    const extra = Math.max(0, block.length - open.length);
    const tail = open.slice(open.length - (block.length - extra));
    block.forEach((r, k) => {
      if (k < extra) items.push({ e: r });
      else tail[k - extra].result = r;
    });
    block = [];
    open = [];
  };
  for (const e of steps) {
    if (e.kind === "result") { block.push(e); continue; }
    settle();
    if (e.kind === "thinking" && !e.text) continue;   // counted in the summary line, nothing to show
    const it: StepItem = { e };
    items.push(it);
    if (e.kind === "tool") open.push(it);
  }
  settle();
  return items;
}

/** The short form of an output, for the right side of a step line. */
export function shortResult(r?: FeedEvent): string {
  if (!r) return "";
  const lines = (r.text || "").replace(/\s+$/, "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return r.ok === false ? "failed" : "";
  if (r.ok === false) return "";   // the error line is drawn under the step instead
  const joined = lines.join(" · ");
  if (lines.length <= 3 && joined.length <= 48) return joined;
  if (lines.length === 1) return lines[0].length > 60 ? lines[0].slice(0, 57) + "…" : lines[0];
  return `${lines.length} lines`;
}

/** The last line of an error that says what went wrong ("FileNotFoundError: …"). */
export function errorLine(r: FeedEvent): string {
  const lines = (r.text || "").replace(/\s+$/, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const named = [...lines].reverse().find((l) => /error|exception|denied|not found|failed|cannot|no such/i.test(l));
  const line = named || lines[lines.length - 1] || "failed";
  return line.length > 160 ? line.slice(0, 157) + "…" : line;
}
