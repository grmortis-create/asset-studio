import assert from "node:assert/strict";
import { agentName, boxRows, readableJson, type Job } from "../src/components/agentRuns";

const job = (id: string, ts: number, running = false): Job => ({ id, peer: { agent: "codex", text: "", ts, running } });
const jobs = [job("a", 1), job("b", 2), job("c", 3), job("d", 4), job("e", 0, true)];
let box = boxRows(jobs, false);
assert.deepEqual(box.rows.map((j) => j.id), ["e", "d", "c"]);          // working first, then the newest
assert.deepEqual([box.hidden, box.running], [2, 1]);
box = boxRows(jobs, true);
assert.equal(box.rows.length, 5);
assert.equal(boxRows(jobs.slice(0, 2), false).hidden, 0);
assert.equal(jobs[0].id, "a");                                         // the caller's list is not sorted in place
assert.equal(agentName("river"), "DeepSeek");
assert.equal(agentName("kimi"), "kimi");

const long = "It buys the top of a short burst, so one seller moves the price far past the stop and the trade loses.";
const md = readableJson(JSON.stringify({ diagnosis: long, plans: [
  { why: "Short.", let: [], buy: "age > 15 && age < 90", tries: 3, on: false, tags: ["a", "b"] }, { why: long }] }));
assert.equal(md, ["**Diagnosis**", long, "**Plan 1 of 2**",
  "- **Why:** Short.\n- **Buy:** `age > 15 && age < 90`\n- **Tries:** `3`\n- **On:** `false`\n- **Tags:** a, b",
  "**Plan 2 of 2**", "- **Why:** " + long].join("\n\n"));
assert.equal(readableJson("```json\n{\"maxAge\": 5}\n```"), "- **Max Age:** `5`");
for (const other of ["", "Hello", "{not json}", "[1, 2]", "[link](x)", "Text, then {\"a\": 1}", "{}"]) assert.equal(readableJson(other), "");
