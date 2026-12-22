import assert from "node:assert/strict";
import { connectorHits, connectorSlug, connectorState, connectorTitle, toServerJson } from "../src/components/connectors";

const rows = ["claude.ai Claude Docs", "claude.ai Gmail", "claude.ai Google Docs", "flow"].map((name) => ({ name, on: false }));
const hits = (q: string) => connectorHits(rows, q).map((r) => connectorSlug(r.name));
assert.deepEqual(hits(""), []);                       // a bare "/" leaves the room to the skills
assert.deepEqual(hits("m"), []);
assert.deepEqual(hits("mcp"), ["claude-docs", "gmail", "google-docs", "flow"]);
assert.deepEqual(hits("gma"), ["gmail"]);
assert.deepEqual(hits("docs"), ["claude-docs", "google-docs"]);     // any word of the name finds it
assert.deepEqual(hits("google-d"), ["google-docs"]);
assert.deepEqual(connectorHits(undefined, "mcp"), []);
assert.equal(connectorTitle("vids"), "Vids");
assert.equal(connectorState({ name: "x", on: true, status: "connected", tools: ["a"] }).text, "Ready · 1 tool");
assert.equal(connectorState({ name: "x", on: true }).tone, "quiet");

const add = (t: string) => JSON.parse(toServerJson(t)).mcpServers;
assert.deepEqual(add("https://mcp.linear.app/mcp"), { linear: { type: "http", url: "https://mcp.linear.app/mcp" } });
assert.deepEqual(add("npx -y @modelcontextprotocol/server-github@latest"),
  { github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@latest"] } });
assert.deepEqual(add('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp'),
  { sentry: { type: "http", url: "https://mcp.sentry.dev/mcp" } });
assert.deepEqual(add('claude mcp add -e KEY=a=b my-db -- npx -y db-mcp --path "C:/my files"'),
  { "my-db": { command: "npx", args: ["-y", "db-mcp", "--path", "C:/my files"], env: { KEY: "a=b" } } });
assert.deepEqual(add('{"x":{"command":"y"}}'), { x: { command: "y" } });
assert.deepEqual(add('{"mcpServers":{"x":{"command":"y"}}}'), { x: { command: "y" } });
for (const bad of ["", "{", '{"command":"npx","args":[]}', "claude mcp add only-a-name", "claude mcp add -H k:v x https://a.b/c"])
  assert.throws(() => toServerJson(bad), Error);
console.log("connectors: ok");
