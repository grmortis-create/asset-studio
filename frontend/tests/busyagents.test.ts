import assert from "node:assert/strict";
import { busyAgentsOf, helpersOf } from "../src/components/busyAgents";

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

// A job given to another provider is not a chat of that provider: no row of its own (a click on that
// row opened an empty chat). It is a helper of the agent that started it, and it knows how to open.
const feeds = { [P]: { root: P, agent: "claude", providers: ["codex"], jobs: [{ id: "team-1", agent: "codex" }, { id: "team-2", agent: "codex" }] },
  [`codex--${P}`]: { root: P, agent: "codex", jobs: [{ id: "team-3", agent: "river" }] }, other: { root: "other", agent: "claude" } };
assert.deepEqual(busyAgentsOf({ agent_feeds: { [P]: feeds[P] } }), { [P]: ["claude"] });
assert.deepEqual(helpersOf(feeds), { [P]: [
  { id: "team-1", agent: "codex", owner: "claude", feed: P }, { id: "team-2", agent: "codex", owner: "claude", feed: P },
  { id: "team-3", agent: "river", owner: "codex", feed: `codex--${P}` }] });
assert.deepEqual(helpersOf(undefined), {});

// An older backend sends no `work`: its one named agent still shows.
assert.deepEqual(busyAgentsOf({ statuses: { [P]: true }, agents: { [P]: "codex" } }), { [P]: ["codex"] });
assert.deepEqual(busyAgentsOf({}), {});

console.log("busy agents: ok");
