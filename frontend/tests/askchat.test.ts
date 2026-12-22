import assert from "node:assert/strict";
import { askTarget, askSession } from "../src/components/askChat";

const agents = ["claude", "codex", "river"].map(id => ({
  id, name:id, streams:true, custom:id === "river", note:id === "river" ? "DeepSeek-v4" : ""
}));
assert.equal(askTarget("hello",agents,"claude"),null);
assert.equal(askTarget("/ask GPT check",agents,"claude")?.agent.id,"codex");
assert.equal(askTarget("/ask opus fix it",agents,"codex")?.message,"fix it");
assert.equal(askTarget("/ask deepseek check",agents,"codex")?.agent.id,"river");
for (const line of ["/ask","/ask codex","/ask codex hello","/ask unknown hello"])
  assert.throws(() => askTarget(line,agents,"codex"));
assert.equal(askSession([]),"");
assert.equal(askSession([{type:"session", id:"selected"}]),"selected");
assert.throws(() => askSession([{type:"new"}]));
assert.throws(() => askSession([{type:"session", id:"first"},{type:"session", id:"second"}]));
console.log("Direct chat routing passed");
