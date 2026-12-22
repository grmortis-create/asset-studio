// One name per model id, and the trap that made this file: the rules are substring rules in
// order, so `opus-5` also matches `claude-opus-5-5`. Every id the picker can send is walked here,
// bare and with the `[1m]` suffix the backend adds to any Opus pick.
//
// Run: npm run test:models
import { friendlyModel } from "../src/components/modelLabel";

let pass = 0;
const fails: string[] = [];
function eq(name: string, got: unknown, want: unknown) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) { pass++; return; }
  fails.push(name + "  <- got " + a + ", want " + b);
}
const section = (t: string) => console.log("\n" + t);

section("the Opus family, newest first");
eq("Opus 5.6", friendlyModel("claude-opus-5-6"), "Opus 5.6");
eq("Opus 5.6 with the 1M suffix", friendlyModel("claude-opus-5-6[1m]"), "Opus 5.6");
eq("Opus 5.6 on Bedrock", friendlyModel("global.anthropic.claude-opus-5-6"), "Opus 5.6");
eq("Opus 5.6 written with a dot", friendlyModel("claude-opus-5.6"), "Opus 5.6");
eq("Sonnet 5.6", friendlyModel("claude-sonnet-5-6"), "Sonnet 5.6");
eq("Sonnet 5.6 with the 1M suffix", friendlyModel("claude-sonnet-5-6[1m]"), "Sonnet 5.6");
eq("Haiku 5.5", friendlyModel("claude-haiku-5-5"), "Haiku 5.5");
eq("Opus 5.5", friendlyModel("claude-opus-5-5"), "Opus 5.5");
eq("Opus 5.5 with the 1M suffix", friendlyModel("claude-opus-5-5[1m]"), "Opus 5.5");
eq("Opus 5.5 with a date", friendlyModel("claude-opus-5-5-20260601"), "Opus 5.5");
eq("Opus 5.5 on Bedrock", friendlyModel("us.anthropic.claude-opus-5-5"), "Opus 5.5");
eq("Opus 5.5 written with a dot", friendlyModel("claude-opus-5.5"), "Opus 5.5");
eq("Opus 5 is still Opus 5", friendlyModel("claude-opus-5"), "Opus 5");
eq("Opus 5 with the 1M suffix", friendlyModel("claude-opus-5[1m]"), "Opus 5");
eq("Opus 4.8", friendlyModel("claude-opus-4-8"), "Opus 4.8");
eq("the moving alias", friendlyModel("opus"), "Opus");

section("a model that did not exist when this was written");
eq("Opus 5.7", friendlyModel("claude-opus-5-7[1m]"), "Opus 5.7");
eq("Sonnet 6", friendlyModel("claude-sonnet-6"), "Sonnet 6");
eq("Opus 5 with a date is not 5.20", friendlyModel("claude-opus-5-20260601"), "Opus 5");

section("nothing else moved");
eq("Sonnet 5", friendlyModel("claude-sonnet-5"), "Sonnet 5");
eq("Sonnet 4.6", friendlyModel("claude-sonnet-4-6"), "Sonnet 4.6");
eq("the Sonnet alias", friendlyModel("sonnet"), "Sonnet");
eq("Haiku 4.5 by its dated id", friendlyModel("claude-haiku-4-5-20251001"), "Haiku 4.5");
eq("Haiku 4.5 by its plain id", friendlyModel("claude-haiku-4-5"), "Haiku 4.5");
eq("the Haiku alias", friendlyModel("haiku"), "Haiku");

section("Sonnet 5.5 is not Sonnet 5 (the same substring trap)");
eq("Sonnet 5.5", friendlyModel("claude-sonnet-5-5"), "Sonnet 5.5");
eq("Sonnet 5.5 with the 1M suffix", friendlyModel("claude-sonnet-5-5[1m]"), "Sonnet 5.5");
eq("Sonnet 5.5 written with a dot", friendlyModel("claude-sonnet-5.5"), "Sonnet 5.5");
eq("Sonnet 5 is still Sonnet 5", friendlyModel("claude-sonnet-5[1m]"), "Sonnet 5");
eq("Fable 5.1", friendlyModel("claude-fable-5-1"), "Fable 5.1");
eq("Fable 5", friendlyModel("claude-fable-5"), "Fable 5");
eq("Mythos 5.1", friendlyModel("claude-mythos-5-1"), "Mythos 5.1");
eq("Mythos 5", friendlyModel("claude-mythos-5"), "Mythos 5");
eq("Kimi K3", friendlyModel("kimi-k3"), "Kimi K3");
eq("nothing at all", friendlyModel(""), "");
eq("an id nobody listed", friendlyModel("claude-zephyr-9"), "zephyr 9");

section("Codex models, as Codex 0.159 lists them");
eq("GPT-6.1 Sol", friendlyModel("gpt-6.1-sol"), "GPT-6.1 Sol");
eq("GPT-6 Astra", friendlyModel("gpt-6-astra"), "GPT-6 Astra");
eq("GPT-5.6 Terra", friendlyModel("gpt-5.6-terra"), "GPT-5.6 Terra");
eq("GPT-5.5", friendlyModel("gpt-5.5"), "GPT-5.5");
eq("a two-word suffix", friendlyModel("gpt-5.4-mini-fast"), "GPT-5.4 Mini Fast");
eq("gpt inside another id is not a GPT label", friendlyModel("claude-gpt-x"), "gpt x");

console.log("\n" + pass + " passed, " + fails.length + " failed");
if (fails.length) {
  for (const f of fails) console.log("  FAIL " + f);
  process.exit(1);
}
