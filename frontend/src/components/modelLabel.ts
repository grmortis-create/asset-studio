// One short name for a model id, wherever the Studio shows one.
//
// It lived inside ModelBadge.tsx until Opus 5.5 shipped and showed why it belongs in a file with a
// test: a list of substring rules matched `opus-5` inside `claude-opus-5-5`, and the badge called the
// new model "Opus 5". The version is now read out of the id, and `models.test.ts` walks every id the
// picker can send, with and without the `[1m]` suffix the backend adds.

export function friendlyModel(id: string): string {
  const m = (id || "").toLowerCase();
  if (!m) return "";
  // Any version of a known family reads itself, so a new model needs no line here. A date after the
  // version is not part of it: opus-5-20260601 is Opus 5.
  const c = /(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2}))?(?!\d)/.exec(m);
  if (c) return `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? "." + c[3] : ""}`;
  if (m.includes("opus")) return "Opus";
  if (m.includes("sonnet")) return "Sonnet";
  if (m.includes("haiku")) return "Haiku";
  if (m.includes("mythos")) return "Mythos 5";
  if (m.includes("fable")) return "Fable 5";
  if (m.includes("kimi-k3")) return "Kimi K3";
  if (m.includes("kimi-k2")) return "Kimi K2";
  if (m.includes("kimi")) return "Kimi";
  // Codex: gpt-6.1-sol -> GPT-6.1 Sol, gpt-6-astra -> GPT-6 Astra, gpt-5.5 -> GPT-5.5
  const g = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/.exec(m);
  if (g) return `GPT-${g[1]}${g[2] ? " " + g[2].split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") : ""}`;
  return id.replace(/^claude-/, "").replace(/-/g, " ");
}
