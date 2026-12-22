// The compact chat's step box (Settings → Appearance → Chat layout → Compact).
//
// A result carries no tool id, so which output sits under which step is decided by order. The
// shapes below are copied from real feeds: Claude answers side-by-side calls in order, while the
// Codex and DeepSeek feeds record no output for a Read. Giving each output to the OLDEST open
// step put a shell command's output under the Read before it.
//
// Run: npm run test:steps

import type { FeedEvent } from "../src/types";
import { errorLine, isStep, pairSteps, shortResult } from "../src/components/steps";

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, extra = "") {
  if (cond) pass++;
  else fails.push(name + (extra ? ` (${extra})` : ""));
}

const T = (tool: string, extra: Partial<FeedEvent> = {}): FeedEvent => ({ kind: "tool", ts: "", tool, title: tool, ...extra });
const R = (text: string, okv = true): FeedEvent => ({ kind: "result", ts: "", text, ok: okv });
const TH = (text = "", tokens = 0): FeedEvent => ({ kind: "thinking", ts: "", text, tokens });
const owner = (items: ReturnType<typeof pairSteps>, text: string) =>
  items.find((it) => it.result?.text === text)?.e.tool ?? (items.some((it) => it.e.text === text) ? "own row" : "none");

// Claude: two calls side by side, then their two outputs, in order.
{
  const items = pairSteps([T("Grep"), T("Glob"), R("grep out"), R("glob out")]);
  ok("parallel: first output to the first call", owner(items, "grep out") === "Grep", owner(items, "grep out"));
  ok("parallel: second output to the second call", owner(items, "glob out") === "Glob", owner(items, "glob out"));
}

// Codex / DeepSeek: a Read with no output, then a shell call and its output.
{
  const items = pairSteps([T("Read"), T("PowerShell"), R("ps out")]);
  ok("read gap: the output is the shell's", owner(items, "ps out") === "PowerShell", owner(items, "ps out"));
  ok("read gap: the Read has no output", !items.find((it) => it.e.tool === "Read")?.result);
}

// A run of Reads and shell calls, as the Codex doom-2 feed has it.
{
  const items = pairSteps([T("Read"), T("PowerShell"), R("a"), T("Read"), T("Read"), T("PowerShell"), R("b"), T("PowerShell"), R("c")]);
  ok("codex run: a", owner(items, "a") === "PowerShell");
  ok("codex run: b", owner(items, "b") === "PowerShell" && items[4].result?.text === "b", JSON.stringify(items.map(i => i.e.tool)));
  ok("codex run: c", items[5].result?.text === "c");
  ok("codex run: no Read holds an output", items.filter((it) => it.e.tool === "Read").every((it) => !it.result));
}

// An output before any call (the box starts mid-turn) keeps a row of its own.
{
  const items = pairSteps([R("early"), T("Bash"), R("late")]);
  ok("orphan: own row", items[0].e.kind === "result" && items[0].e.text === "early");
  ok("orphan: the next output still pairs", owner(items, "late") === "Bash");
}

// Thinking: a bare one is only counted; one with text is a row and does not break the pairing.
{
  const items = pairSteps([TH("", 180), T("Bash"), TH("let me check"), T("Read"), R("read out")]);
  ok("thinking: a bare one is not a row", !items.some((it) => it.e.kind === "thinking" && !it.e.text));
  ok("thinking: one with text is a row", items.some((it) => it.e.kind === "thinking" && it.e.text === "let me check"));
  ok("thinking: the output is the last call's", owner(items, "read out") === "Read", owner(items, "read out"));
}

// Which rows fold in.
ok("step: a tool", isStep(T("Bash")));
ok("step: an output", isStep(R("x")));
ok("step: thinking", isStep(TH("x")));
ok("not a step: an image being made (its card stays big)", !isStep(T("ImageGen")));
ok("not a step: an answer", !isStep({ kind: "text", ts: "", text: "hi" }));
ok("not a step: your prompt", !isStep({ kind: "user", ts: "", text: "hi" }));
ok("not a step: a question", !isStep({ kind: "question", ts: "", text: "?" }));
ok("not a step: an agent row without its record", !isStep({ kind: "agent", ts: "" }));

// The short output on the right of a step line.
ok("short: three numbers on one line", shortResult(R("41.2\n38.9\n44.0\n")) === "41.2 · 38.9 · 44.0", shortResult(R("41.2\n38.9\n44.0\n")));
ok("short: many lines are counted", shortResult(R(Array.from({ length: 24 }, (_, i) => `line ${i} of the output`).join("\n"))) === "24 lines");
ok("short: one long line is cut", shortResult(R("x".repeat(200))).endsWith("…"));
ok("short: a failure draws its error line instead", shortResult(R("Exit code 1\nboom", false)) === "");
ok("short: nothing for no output", shortResult(undefined) === "");

// The error line under a failed step names the error, not the traceback's first line.
{
  const tb = 'Exit code 1\nTraceback (most recent call last):\n  File "tools/loudnorm.py", line 12\nFileNotFoundError: ffmpeg not on PATH';
  ok("error line: the named error", errorLine(R(tb, false)) === "FileNotFoundError: ffmpeg not on PATH", errorLine(R(tb, false)));
  ok("error line: the last line when nothing is named", errorLine(R("Exit code 2\nsomething odd", false)) === "something odd");
}

console.log(`steps: ${pass} passed, ${fails.length} failed`);
if (fails.length) { for (const f of fails) console.log("  FAIL " + f); process.exit(1); }
