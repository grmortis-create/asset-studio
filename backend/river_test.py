"""River AI + the DeepSeek-V4.1-Flash engine: the preset exists, its window and reasoning reach
the model, and the CLI's own effort is carried across the OpenAI bridge as `reasoning_effort`.

Every number here was read out of the River docs, not recalled:
  https://docs.river.ai/guides/inference/            (base_url https://api.river.ai/v1)
  https://docs.river.ai/guides/inference-models/     (DeepSeek-V4.1-Flash: 1,048,576 window,
                                                      393,216 max output)
  https://docs.river.ai/guides/inference-controls/   (reasoning_effort none/low/high/max, off by
                                                      default; reasoning arrives as reasoning_content)

Reads settings but never writes them, so running it cannot change the Studio's own state.
Run from backend/:  python river_test.py
"""
import io
import sys

sys.path.insert(0, ".")
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")

from asset_studio import chat_providers, openai_bridge   # noqa: E402

ok = fail = 0


def check(label, cond, extra=""):
    global ok, fail
    if cond:
        ok += 1
        print("  PASS  " + label)
    else:
        fail += 1
        print("  FAIL  " + label + "   " + str(extra))


print("The preset is offered and points at the real endpoint")
p = chat_providers.preset("river")
check("a River preset exists", bool(p), p)
check("it is served through the OpenAI bridge", p.get("protocol") == "openai", p.get("protocol"))
check("the base URL is River's own", p.get("base_url") == "https://api.river.ai/v1", p.get("base_url"))
check("DeepSeek-V4.1-Flash is the default", p.get("default_model") == "deepseek-ai/DeepSeek-V4.1-Flash",
      p.get("default_model"))
check("its 1,048,576-token window is stated", p.get("context_window") == 1_048_576, p.get("context_window"))
check("thinking is on by default (effort max)", p.get("reasoning_effort") == "max", p.get("reasoning_effort"))
check("it streams through the Studio", p.get("force_stream") is True)
check("the whole model list is on it", p.get("default_model") in (p.get("models") or []), p.get("models"))

print()
print("validate() keeps the reasoning knobs and rejects junk")
clean = chat_providers.validate({**p, "reasoning_effort": "High", "max_output_tokens": "12345"},
                                updating="river")
check("effort is kept, lowercased", clean["reasoning_effort"] == "high", clean["reasoning_effort"])
check("the output budget is kept as an int", clean["max_output_tokens"] == 12345, clean["max_output_tokens"])
junk = chat_providers.validate({**p, "max_output_tokens": "not a number"}, updating="river")
check("a non-numeric budget falls back to 0", junk["max_output_tokens"] == 0, junk["max_output_tokens"])

print()
print("The CLI's effort crosses the bridge as reasoning_effort")
on = {"type": "enabled", "budget_tokens": 60000}
check("a big budget becomes max",
      openai_bridge.to_openai({"thinking": on, "messages": []}, "m")["reasoning_effort"] == "max")
check("a mid budget becomes high",
      openai_bridge.to_openai({"thinking": {"type": "enabled", "budget_tokens": 20000}, "messages": []},
                              "m")["reasoning_effort"] == "high")
check("a small budget becomes low",
      openai_bridge.to_openai({"thinking": {"type": "enabled", "budget_tokens": 4000}, "messages": []},
                              "m")["reasoning_effort"] == "low")
check("no thinking sends nothing the model did not ask for",
      "reasoning_effort" not in openai_bridge.to_openai({"messages": []}, "m"))

print()
print("A provider-pinned effort turns thinking ON, and the deeper of the two wins")
check("the provider's max carries when the CLI sends none",
      openai_bridge.to_openai({"messages": []}, "m", {"reasoning_effort": "max"})["reasoning_effort"] == "max")
# The pinned value is a FLOOR, never a ceiling: a chat at high must not be pulled down by a pinned low.
check("a pinned low never weakens a CLI high",
      openai_bridge.to_openai({"thinking": {"type": "enabled", "budget_tokens": 20000}, "messages": []},
                              "m", {"reasoning_effort": "low"})["reasoning_effort"] == "high")
check("a pinned max raises a CLI low",
      openai_bridge.to_openai({"thinking": {"type": "enabled", "budget_tokens": 4000}, "messages": []},
                              "m", {"reasoning_effort": "max"})["reasoning_effort"] == "max")
check("an unknown pinned value is ignored",
      openai_bridge.to_openai({"messages": []}, "m", {"reasoning_effort": "extreme"}) .get("reasoning_effort") is None)

print()
print("The chat's effort menu offers exactly DeepSeek's real tiers")
check("the preset names its tiers", chat_providers.preset("river").get("efforts") == ["none", "low", "high", "max"],
      chat_providers.preset("river").get("efforts"))
check("validate() keeps them", clean["efforts"] == ["none", "low", "high", "max"], clean["efforts"])
from asset_studio import agents as _agents   # noqa: E402
row = [a for a in _agents._list_agents_build() if a["id"] == "river"]
if row:
    check("the agent row carries them to the UI", row[0].get("efforts") == ["none", "low", "high", "max"],
          row[0].get("efforts"))
    check("and the pinned default effort", row[0].get("default_effort") == "max", row[0].get("default_effort"))
else:
    print("  (river provider not saved on this machine — skipping the agent-row check)")

print()
print("A provider saved before the protocol field is still routed as OpenAI")
from asset_studio.routers import chat_models as _cm   # noqa: E402
old = {"id": "river", "protocol": "anthropic", "force_stream": True, "base_url": "https://api.river.ai/v1",
       "reasoning_effort": "max"}
check("River saved as anthropic+force_stream reads as OpenAI",
      _cm._is_openai(old) is True)
check("a genuine Anthropic endpoint stays Anthropic",
      _cm._is_openai({"id": "glm", "protocol": "anthropic", "base_url": "https://api.z.ai/api/anthropic"}) is False)
check("an OpenAI provider is OpenAI",
      _cm._is_openai({"id": "x", "protocol": "openai", "base_url": "https://x/v1"}) is True)

print()
print("A thinking delta is substance, so the caller sees it and the turn reads busy")
delta = b'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n'
check("a thinking delta counts as substance", _cm._chunk_has_substance(delta) is True)
opening = b'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n'
check("a bare opening event does not", _cm._chunk_has_substance(opening) is False)

print()
print("The output budget reaches the request, respecting the reasoning floor")
out = openai_bridge.to_openai({"max_tokens": 256, "messages": []}, "m", {"max_output_tokens": 393216})
check("the provider's budget is asked for", out["max_tokens"] == 393216, out.get("max_tokens"))
out2 = openai_bridge.to_openai({"max_tokens": 256, "messages": []}, "m")
check("with none named, the reasoning floor still applies", out2["max_tokens"] == openai_bridge._REASONING_FLOOR,
      out2.get("max_tokens"))

print("\n  %d passed, %d failed" % (ok, fail))
sys.exit(1 if fail else 0)
