import assert from "node:assert/strict";
import { busyAgentsOf } from "../src/components/busyAgents";

const P = "c--Users-me-GAME";
const work = (...agents: string[]) =>
  Object.fromEntries(agents.map((a) => [a === "claude" ? P : `${a}--${P}`, { agent: a }]));

// Two agents in one folder: both, whichever of them the single-agent map names.
for (const named of ["claude", "codex"])
  assert.deepEqual(busyAgentsOf({ statuses: { [P]: true }, agents: { [P]: named }, work: work("codex", "claude") }),
    { [P]: ["claude", "codex"] });

// One stops: the other stays. Both stop: none.
assert.deepEqual(busyAgentsOf({ statuses: { [P]: true }, agents: { [P]: "codex" }, work: work("codex") }), { [P]: ["codex"] });
assert.deepEqual(busyAgentsOf({ statuses: { [P]: true }, agents: { [P]: "claude" }, work: work("claude") }), { [P]: ["claude"] });
assert.deepEqual(busyAgentsOf({ statuses: { [P]: false }, agents: { [P]: "codex" }, work: {} }), {});

// Three, in the Explorer's own order, and never mixed with another folder.
assert.deepEqual(busyAgentsOf({ work: { ...work("river", "codex", "claude"), other: { agent: "claude" } } }),
  { [P]: ["claude", "codex", "river"], other: ["claude"] });

// An agent that only waits on its subagents counts, once.
assert.deepEqual(busyAgentsOf({ work: work("claude"), agent_feeds: {
  [P]: { root: P, agent: "claude" }, [`codex--${P}`]: { root: P, agent: "codex" } } }), { [P]: ["claude", "codex"] });

// Side jobs keep their owning conversation but light up each provider once.
assert.deepEqual(busyAgentsOf({ work: work("codex"), agent_feeds: {
  [`codex--${P}`]: { root: P, agent: "codex", providers: ["claude", "claude", "river"] }
} }), { [P]: ["claude", "codex", "river"] });

// An older backend sends no `work`: its one named agent still shows.
assert.deepEqual(busyAgentsOf({ statuses: { [P]: true }, agents: { [P]: "codex" } }), { [P]: ["codex"] });
assert.deepEqual(busyAgentsOf({}), {});

console.log("busy agents: ok");
