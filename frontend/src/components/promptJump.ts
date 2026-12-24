import type { PromptRow } from "../types";

/** The name SessionFeed gives the row of this prompt. A Claude row has an id; a GPT row has only
 *  its text. The text is cut HERE, in JavaScript, because an emoji counts as two here and as one
 *  in Python: a cut made there would name a row that does not exist. */
export const promptJump = (p: PromptRow): string => p.key !== undefined ? `u:${p.key.slice(0, 120)}` : `id:${p.id}`;
export const answerJump = (p: PromptRow): string => `a:${(p.answer || "").slice(0, 120)}`;

/** Today: the clock. Before that: the day too, because a conversation can be months long. */
export function whenOf(at: number, now = Date.now()): string {
  if (!at) return "";
  const d = new Date(at * 1000), two = (n: number) => String(n).padStart(2, "0");
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? clock
    : `${d.getDate()} ${d.toLocaleString("en", { month: "short" })} ${clock}`;
}
