import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Boxes,
  Check,
  Cloud,
  Cpu,
  DollarSign,
  Download,
  KeyRound,
  Palette,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wrench,
} from "lucide-react";
import { api } from "../api/client";
import { useStore } from "../store/useStore";
import { STAGES } from "../types";
import type { Generator, KeyInfo, ProviderInfo, SetupTask, StageType } from "../types";
import { Empty, Section, Spinner, cls, fmtCost } from "../components/ui";
import { THEMES } from "../theme";
import { ChatModelsSection, PluginsSection } from "./SettingsPanes";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
const toast = (m: string, k: "info" | "ok" | "warn" | "danger" = "info") =>
  useStore.getState().toast(m, k);

const TOOL_FIELDS: { key: string; label: string; placeholder: string; hint: string }[] = [
  { key: "comfyui_url", label: "ComfyUI URL", placeholder: "http://127.0.0.1:8188", hint: "Local Stable Diffusion / Flux server" },
  { key: "blender_path", label: "Blender path", placeholder: "blender", hint: "On PATH, or absolute path to blender.exe" },
  { key: "gltf_transform_cmd", label: "gltf-transform command", placeholder: "gltf-transform", hint: "npm i -g @gltf-transform/cli" },
  { key: "trellis_url", label: "TRELLIS URL", placeholder: "http://127.0.0.1:7860", hint: "Gradio image→3D server" },
  { key: "hunyuan_url", label: "Hunyuan3D URL", placeholder: "http://127.0.0.1:8080", hint: "Hunyuan3D inference server" },
  { key: "unirig_path", label: "UniRig path", placeholder: "", hint: "Path to UniRig checkout (auto-rigging)" },
];

const RESULT_EXT: Record<string, string> = { image: ".png", model: ".glb", texture: ".png" };

const OPENAI_TEMPLATE = {
  id: "openai-images",
  name: "OpenAI Images (gpt-image-1)",
  stage: "image2d" as StageType,
  kind: "api" as const,
  endpoint: "https://api.openai.com/v1/images/generations",
  method: "POST" as const,
  requires_key: true,
  key_name: "openai",
  headers: {
    Authorization: "Bearer {key}",
    "Content-Type": "application/json",
  },
  body: {
    model: "gpt-image-1",
    prompt: "{prompt}",
    size: "{size}",
    n: 1,
  },
  output: { mode: "b64_in_json", json_path: "data.0.b64_json", ext: ".png" },
  result_type: "image",
  cost_per_call: 0.04,
  license_note: "Subject to OpenAI usage policies — verify commercial rights.",
  commercial_ok: true,
  params: [
    { name: "prompt", label: "Prompt", type: "text", default: "" },
    { name: "size", label: "Size", type: "select", options: ["1024x1024", "1024x1536", "1536x1024"], default: "1024x1024" },
  ],
};

// ---------------------------------------------------------------------------
// 1) API keys
// ---------------------------------------------------------------------------
function ApiKeysSection() {
  const [backend, setBackend] = useState("");
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    try {
      const r = await api.keys();
      setBackend(r.backend);
      setKeys(r.keys);
    } catch (e: any) {
      toast(`Failed to load keys: ${e.message}`, "danger");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function save(name: string) {
    const value = drafts[name] ?? "";
    if (!value) {
      toast("Enter a value first", "warn");
      return;
    }
    setBusy(name);
    try {
      await api.setKey(name, value);
      setDrafts((d) => ({ ...d, [name]: "" }));
      toast(`Saved ${name}`, "ok");
      await load();
    } catch (e: any) {
      toast(`Save failed: ${e.message}`, "danger");
    } finally {
      setBusy(null);
    }
  }

  async function remove(name: string) {
    setBusy(name);
    try {
      await api.deleteKey(name);
      toast(`Removed ${name}`, "ok");
      await load();
    } catch (e: any) {
      toast(`Remove failed: ${e.message}`, "danger");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Section
      title="API keys"
      desc="Secrets for paid providers. Stored locally via the keychain backend."
      right={
        <span className="chip">
          <Server size={12} /> {backend || "—"}
        </span>
      }
    >
      {loading ? (
        <div className="py-8 flex justify-center">
          <Spinner />
        </div>
      ) : keys.length === 0 ? (
        <Empty icon={<KeyRound size={24} />} label="No key slots advertised by providers" />
      ) : (
        <div className="space-y-3">
          {keys.map((k) => (
            <div key={k.name} className="flex flex-col sm:flex-row sm:items-end gap-2">
              <div className="flex-1 min-w-0">
                <label className="label flex items-center gap-1.5">
                  <KeyRound size={12} />
                  {k.label}
                  {k.present ? (
                    <span className="chip text-ok ml-1">
                      <Check size={11} /> set
                    </span>
                  ) : (
                    <span className="chip text-warn ml-1">not set</span>
                  )}
                  <span className="text-[10px] text-muted ml-auto">{k.name}</span>
                </label>
                <input
                  className="input font-mono"
                  type="password"
                  autoComplete="off"
                  placeholder={k.present ? "•••• set — type to replace" : "paste secret…"}
                  value={drafts[k.name] ?? ""}
                  onChange={(e) => setDrafts((d) => ({ ...d, [k.name]: e.target.value }))}
                  onKeyDown={(e) => e.key === "Enter" && save(k.name)}
                />
              </div>
              <div className="flex gap-2">
                <button className="btn-primary" disabled={busy === k.name} onClick={() => save(k.name)}>
                  {busy === k.name ? <Spinner size={14} /> : <Save size={15} />} Save
                </button>
                <button
                  className="btn text-danger"
                  disabled={busy === k.name || !k.present}
                  onClick={() => remove(k.name)}
                  title="Remove key"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// 2) Default providers
// ---------------------------------------------------------------------------
function DefaultProvidersSection() {
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [byStage, setByStage] = useState<Record<string, ProviderInfo[]>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  async function load() {
    try {
      const [s, all] = await Promise.all([api.settings(), api.providers()]);
      setDefaults({ ...(s?.default_providers || {}) });
      const grouped: Record<string, ProviderInfo[]> = {};
      for (const p of all) (grouped[p.stage] ||= []).push(p);
      setByStage(grouped);
    } catch (e: any) {
      toast(`Failed to load defaults: ${e.message}`, "danger");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function change(stage: StageType, id: string) {
    const next = { ...defaults, [stage]: id };
    setDefaults(next);
    setSaving(stage);
    try {
      await api.updateSettings({ default_providers: next });
      toast(`Default for ${stage} → ${id}`, "ok");
    } catch (e: any) {
      toast(`Update failed: ${e.message}`, "danger");
    } finally {
      setSaving(null);
    }
  }

  return (
    <Section title="Default providers" desc="The pre-selected engine for each pipeline stage.">
      {loading ? (
        <div className="py-8 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {STAGES.map((st) => {
            const opts = byStage[st.id] || [];
            return (
              <div key={st.id}>
                <label className="label flex items-center gap-1.5">
                  {st.label}
                  {saving === st.id && <Spinner size={11} />}
                </label>
                <select
                  className="input"
                  value={defaults[st.id] ?? ""}
                  onChange={(e) => change(st.id, e.target.value)}
                >
                  {!defaults[st.id] && <option value="">— pick —</option>}
                  {opts.map((p) => (
                    <option key={p.id} value={p.id} disabled={!p.available}>
                      {p.kind === "api" ? "☁ " : "▣ "}
                      {p.name}
                      {p.available ? "" : " · unavailable"}
                    </option>
                  ))}
                  {opts.length === 0 && <option value={defaults[st.id] || ""}>{defaults[st.id] || "none"}</option>}
                </select>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// 3) Local tools & endpoints
// ---------------------------------------------------------------------------
function ToolsSection() {
  const [tools, setTools] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .settings()
      .then((s) => setTools({ ...(s?.tools || {}) }))
      .catch((e: any) => toast(`Failed to load tools: ${e.message}`, "danger"))
      .finally(() => setLoading(false));
  }, []);

  async function save() {
    setSaving(true);
    try {
      await api.updateSettings({ tools: { ...tools } });
      toast("Tool paths saved", "ok");
    } catch (e: any) {
      toast(`Save failed: ${e.message}`, "danger");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Section
      title="Local tools & endpoints"
      desc="Point the studio at your installed binaries and inference servers."
      right={
        <button className="btn-primary" disabled={saving || loading} onClick={save}>
          {saving ? <Spinner size={14} /> : <Save size={15} />} Save tools
        </button>
      }
    >
      {loading ? (
        <div className="py-8 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {TOOL_FIELDS.map((f) => (
            <div key={f.key}>
              <label className="label flex items-center gap-1.5">
                <Wrench size={12} /> {f.label}
              </label>
              <input
                className="input font-mono"
                value={tools[f.key] ?? ""}
                placeholder={f.placeholder}
                onChange={(e) => setTools((t) => ({ ...t, [f.key]: e.target.value }))}
              />
              <p className="text-[10px] text-muted mt-1">{f.hint}</p>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// 4) Add a new AI (custom provider)
// ---------------------------------------------------------------------------
interface CustomForm {
  id: string;
  name: string;
  stage: StageType;
  endpoint: string;
  method: "GET" | "POST";
  requires_key: boolean;
  key_name: string;
  headers: string;
  body: string;
  outputMode: "binary" | "url_in_json" | "b64_in_json";
  json_path: string;
  ext: string;
  result_type: "image" | "model" | "texture";
  cost_per_call: number;
  license_note: string;
  commercial_ok: boolean;
  params: string;
}

const EMPTY_FORM: CustomForm = {
  id: "",
  name: "",
  stage: "image2d",
  endpoint: "",
  method: "POST",
  requires_key: true,
  key_name: "",
  headers: '{\n  "Content-Type": "application/json"\n}',
  body: '{\n  "prompt": "{prompt}"\n}',
  outputMode: "url_in_json",
  json_path: "data.0.url",
  ext: ".png",
  result_type: "image",
  cost_per_call: 0,
  license_note: "",
  commercial_ok: true,
  params: '[\n  { "name": "prompt", "label": "Prompt", "type": "text" }\n]',
};

function CustomProvidersSection() {
  const [form, setForm] = useState<CustomForm>(EMPTY_FORM);
  const [existing, setExisting] = useState<any[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);

  function up<K extends keyof CustomForm>(k: K, v: CustomForm[K]) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  async function loadList() {
    try {
      setExisting(await api.listCustom());
    } catch (e: any) {
      toast(`Failed to list custom AIs: ${e.message}`, "danger");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    loadList();
  }, []);

  function useTemplate() {
    const t = OPENAI_TEMPLATE;
    setForm({
      id: t.id,
      name: t.name,
      stage: t.stage,
      endpoint: t.endpoint,
      method: t.method,
      requires_key: t.requires_key,
      key_name: t.key_name,
      headers: JSON.stringify(t.headers, null, 2),
      body: JSON.stringify(t.body, null, 2),
      outputMode: t.output.mode as CustomForm["outputMode"],
      json_path: t.output.json_path,
      ext: t.output.ext,
      result_type: t.result_type as CustomForm["result_type"],
      cost_per_call: t.cost_per_call,
      license_note: t.license_note,
      commercial_ok: t.commercial_ok,
      params: JSON.stringify(t.params, null, 2),
    });
    toast("Template loaded — tweak then save", "info");
  }

  function parseJSON(label: string, raw: string, fallback: any): any | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed);
    } catch (e: any) {
      toast(`Bad JSON in ${label}: ${e.message}`, "danger");
      return undefined;
    }
  }

  async function submit() {
    if (!form.id.trim() || !form.name.trim() || !form.endpoint.trim()) {
      toast("id, name and endpoint are required", "warn");
      return;
    }
    const headers = parseJSON("Headers", form.headers, {});
    if (headers === undefined) return;
    const body = parseJSON("Body", form.body, {});
    if (body === undefined) return;
    const params = parseJSON("Params", form.params, []);
    if (params === undefined) return;
    if (!Array.isArray(params)) {
      toast("Params must be a JSON array", "danger");
      return;
    }

    const spec = {
      id: form.id.trim(),
      name: form.name.trim(),
      stage: form.stage,
      kind: "api",
      endpoint: form.endpoint.trim(),
      method: form.method,
      requires_key: form.requires_key,
      key_name: form.key_name.trim() || form.id.trim(),
      headers,
      body,
      output: { mode: form.outputMode, json_path: form.json_path.trim(), ext: form.ext.trim() || RESULT_EXT[form.result_type] },
      result_type: form.result_type,
      cost_per_call: Number(form.cost_per_call) || 0,
      license_note: form.license_note.trim(),
      commercial_ok: form.commercial_ok,
      params,
    };

    setSubmitting(true);
    try {
      await api.upsertCustom(spec);
      toast(`Saved custom AI "${spec.name}"`, "ok");
      setForm(EMPTY_FORM);
      await loadList();
      await api.reloadProviders().catch(() => {});
    } catch (e: any) {
      toast(`Save failed: ${e.message}`, "danger");
    } finally {
      setSubmitting(false);
    }
  }

  async function del(id: string) {
    try {
      await api.deleteCustom(id);
      toast(`Deleted ${id}`, "ok");
      await loadList();
      await api.reloadProviders().catch(() => {});
    } catch (e: any) {
      toast(`Delete failed: ${e.message}`, "danger");
    }
  }

  function edit(spec: any) {
    setForm({
      id: spec.id || "",
      name: spec.name || "",
      stage: (spec.stage as StageType) || "image2d",
      endpoint: spec.endpoint || "",
      method: spec.method === "GET" ? "GET" : "POST",
      requires_key: !!spec.requires_key,
      key_name: spec.key_name || "",
      headers: JSON.stringify(spec.headers || {}, null, 2),
      body: JSON.stringify(spec.body || {}, null, 2),
      outputMode: (spec.output?.mode as CustomForm["outputMode"]) || "url_in_json",
      json_path: spec.output?.json_path || "",
      ext: spec.output?.ext || ".png",
      result_type: (spec.result_type as CustomForm["result_type"]) || "image",
      cost_per_call: Number(spec.cost_per_call) || 0,
      license_note: spec.license_note || "",
      commercial_ok: spec.commercial_ok !== false,
      params: JSON.stringify(spec.params || [], null, 2),
    });
    toast(`Editing "${spec.name || spec.id}"`, "info");
    if (typeof window !== "undefined") window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
  }

  return (
    <Section
      title="Add a new AI"
      desc="Wire any image / 3D REST API into the studio — no code, just a JSON spec."
      right={
        <button className="btn" onClick={useTemplate}>
          <Sparkles size={15} /> Use template
        </button>
      }
    >
      {/* existing list */}
      <div className="mb-4">
        <div className="label">Your custom providers</div>
        {loading ? (
          <Spinner />
        ) : existing.length === 0 ? (
          <p className="text-xs text-muted">None yet. Build one below or start from the template.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {existing.map((c) => (
              <div key={c.id} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-panel2 border border-line">
                <Cloud size={14} className="text-accent shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-medium truncate">{c.name || c.id}</div>
                  <div className="text-[11px] text-muted truncate">
                    {c.stage} · {c.method || "POST"} · {c.endpoint}
                  </div>
                </div>
                <div className="ml-auto flex items-center gap-2 shrink-0">
                  {c.commercial_ok === false && <span className="chip text-danger">non-commercial</span>}
                  <button className="btn-ghost !px-2 !py-1" title="Edit" onClick={() => edit(c)}>
                    <SlidersHorizontal size={14} />
                  </button>
                  <button className="btn-ghost !px-2 !py-1 text-danger" title="Delete" onClick={() => del(c.id)}>
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* form */}
      <div className="border-t border-line pt-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="label">ID (slug)</label>
            <input className="input font-mono" value={form.id} placeholder="my-api" onChange={(e) => up("id", e.target.value)} />
          </div>
          <div>
            <label className="label">Display name</label>
            <input className="input" value={form.name} placeholder="My API" onChange={(e) => up("name", e.target.value)} />
          </div>
          <div>
            <label className="label">Stage</label>
            <select className="input" value={form.stage} onChange={(e) => up("stage", e.target.value as StageType)}>
              {STAGES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label">HTTP method</label>
            <select className="input" value={form.method} onChange={(e) => up("method", e.target.value as "GET" | "POST")}>
              <option value="POST">POST</option>
              <option value="GET">GET</option>
            </select>
          </div>
        </div>

        <div>
          <label className="label">Endpoint URL</label>
          <input
            className="input font-mono"
            value={form.endpoint}
            placeholder="https://api.example.com/v1/images"
            onChange={(e) => up("endpoint", e.target.value)}
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
          <label className="flex items-center gap-2 cursor-pointer select-none py-2">
            <input type="checkbox" checked={form.requires_key} onChange={(e) => up("requires_key", e.target.checked)} />
            <span className="text-sm">Requires an API key</span>
          </label>
          <div>
            <label className="label">Key name (slot)</label>
            <input
              className="input font-mono"
              value={form.key_name}
              placeholder="defaults to ID"
              disabled={!form.requires_key}
              onChange={(e) => up("key_name", e.target.value)}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="label">Headers (JSON) — use {"{key}"} for the secret</label>
            <textarea
              className="input font-mono min-h-[110px] resize-y"
              value={form.headers}
              spellCheck={false}
              onChange={(e) => up("headers", e.target.value)}
            />
          </div>
          <div>
            <label className="label">Body (JSON) — {"{prompt}"}, {"{size}"}, … from params</label>
            <textarea
              className="input font-mono min-h-[110px] resize-y"
              value={form.body}
              spellCheck={false}
              onChange={(e) => up("body", e.target.value)}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="label">Output mode</label>
            <select
              className="input"
              value={form.outputMode}
              onChange={(e) => up("outputMode", e.target.value as CustomForm["outputMode"])}
            >
              <option value="binary">binary (raw bytes)</option>
              <option value="url_in_json">url_in_json</option>
              <option value="b64_in_json">b64_in_json</option>
            </select>
          </div>
          <div>
            <label className="label">JSON path</label>
            <input
              className="input font-mono"
              value={form.json_path}
              placeholder="data.0.url"
              disabled={form.outputMode === "binary"}
              onChange={(e) => up("json_path", e.target.value)}
            />
          </div>
          <div>
            <label className="label">File extension</label>
            <input className="input font-mono" value={form.ext} placeholder=".png" onChange={(e) => up("ext", e.target.value)} />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="label">Result type</label>
            <select
              className="input"
              value={form.result_type}
              onChange={(e) => {
                const rt = e.target.value as CustomForm["result_type"];
                up("result_type", rt);
                if (!form.ext || form.ext === ".png" || form.ext === ".glb") up("ext", RESULT_EXT[rt]);
              }}
            >
              <option value="image">image</option>
              <option value="model">model</option>
              <option value="texture">texture</option>
            </select>
          </div>
          <div>
            <label className="label">Cost per call ($)</label>
            <input
              className="input"
              type="number"
              min={0}
              step={0.001}
              value={form.cost_per_call}
              onChange={(e) => up("cost_per_call", parseFloat(e.target.value) || 0)}
            />
          </div>
          <label className="flex items-center gap-2 cursor-pointer select-none self-end py-2">
            <input type="checkbox" checked={form.commercial_ok} onChange={(e) => up("commercial_ok", e.target.checked)} />
            <span className="text-sm">Commercial use OK</span>
          </label>
        </div>

        <div>
          <label className="label">License note</label>
          <input
            className="input"
            value={form.license_note}
            placeholder="Check vendor terms"
            onChange={(e) => up("license_note", e.target.value)}
          />
        </div>

        <div>
          <label className="label">Params (JSON array of {"{ name, label, type, default, options? }"})</label>
          <textarea
            className="input font-mono min-h-[110px] resize-y"
            value={form.params}
            spellCheck={false}
            onChange={(e) => up("params", e.target.value)}
          />
        </div>

        <div className="flex gap-2">
          <button className="btn-primary" disabled={submitting} onClick={submit}>
            {submitting ? <Spinner size={14} /> : <Plus size={15} />} Save custom AI
          </button>
          <button className="btn" disabled={submitting} onClick={() => setForm(EMPTY_FORM)}>
            Reset
          </button>
        </div>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// 5) Providers overview
// ---------------------------------------------------------------------------
function ProvidersOverviewSection() {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);

  async function load() {
    try {
      const [ps, errs] = await Promise.all([api.providers(), api.loadErrors().catch(() => ({}))]);
      setProviders(ps);
      setErrors(errs || {});
    } catch (e: any) {
      toast(`Failed to load providers: ${e.message}`, "danger");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function reload() {
    setReloading(true);
    try {
      const r = await api.reloadProviders();
      const errs = (r && (r.errors || r.load_errors)) || {};
      setErrors(errs);
      const n = Object.keys(errs).length;
      toast(n ? `Reloaded with ${n} error(s)` : "Providers reloaded", n ? "warn" : "ok");
      await load();
    } catch (e: any) {
      toast(`Reload failed: ${e.message}`, "danger");
    } finally {
      setReloading(false);
    }
  }

  const grouped = useMemo(() => {
    const g: Record<string, ProviderInfo[]> = {};
    for (const p of providers) (g[p.stage] ||= []).push(p);
    return g;
  }, [providers]);

  const errorEntries = Object.entries(errors);

  return (
    <Section
      title="Providers overview"
      desc="Every engine the studio discovered, grouped by stage."
      right={
        <button className="btn" disabled={reloading} onClick={reload}>
          <RefreshCw size={15} className={cls(reloading && "animate-spin")} /> Reload providers
        </button>
      }
    >
      {errorEntries.length > 0 && (
        <div className="mb-3 rounded-lg border border-danger/40 bg-danger/10 p-3">
          <div className="flex items-center gap-2 text-danger text-sm font-medium mb-1">
            <AlertTriangle size={14} /> Load errors ({errorEntries.length})
          </div>
          <ul className="text-xs text-muted space-y-0.5">
            {errorEntries.map(([k, v]) => (
              <li key={k} className="font-mono">
                <span className="text-warn">{k}</span>: {v}
              </li>
            ))}
          </ul>
        </div>
      )}

      {loading ? (
        <div className="py-8 flex justify-center">
          <Spinner />
        </div>
      ) : providers.length === 0 ? (
        <Empty icon={<Boxes size={24} />} label="No providers found" />
      ) : (
        <div className="space-y-4">
          {STAGES.filter((s) => grouped[s.id]?.length).map((s) => (
            <div key={s.id}>
              <div className="text-xs font-semibold text-muted uppercase tracking-wide mb-2">{s.label}</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {grouped[s.id].map((p) => (
                  <div key={p.id} className="rounded-lg border border-line bg-panel2 p-3">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-sm truncate">{p.name}</span>
                      <span className="chip ml-auto shrink-0">
                        {p.kind === "api" ? <Cloud size={11} /> : <Cpu size={11} />}
                        {p.kind}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center gap-2 flex-wrap text-[11px]">
                      <span className={cls("flex items-center gap-1", p.available ? "text-ok" : "text-warn")}>
                        <span className={cls("w-1.5 h-1.5 rounded-full", p.available ? "bg-ok" : "bg-warn")} />
                        {p.available ? "available" : "unavailable"}
                      </span>
                      <span className="text-muted">· {p.cost_hint}</span>
                      {p.commercial_ok === true && <span className="text-ok">· commercial OK</span>}
                      {p.commercial_ok === false && <span className="text-danger">· non-commercial</span>}
                    </div>
                    {!p.available && p.available_reason && (
                      <p className="mt-1 text-[11px] text-warn">{p.available_reason}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// 6) Cost tracking & budget
// ---------------------------------------------------------------------------
function CostSection() {
  const [summary, setSummary] = useState<any>(null);
  const [budget, setBudget] = useState<number>(5000);
  const [savingBudget, setSavingBudget] = useState(false);
  const [loading, setLoading] = useState(true);

  async function load() {
    try {
      const [sum, s] = await Promise.all([api.catalogSummary(), api.settings()]);
      setSummary(sum);
      setBudget(Number(s?.web_size_budget_kb ?? 5000));
    } catch (e: any) {
      toast(`Failed to load cost data: ${e.message}`, "danger");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    load();
  }, []);

  async function saveBudget() {
    setSavingBudget(true);
    try {
      await api.updateSettings({ web_size_budget_kb: Number(budget) || 0 });
      toast("Web size budget saved", "ok");
    } catch (e: any) {
      toast(`Save failed: ${e.message}`, "danger");
    } finally {
      setSavingBudget(false);
    }
  }

  const byProvider: [string, number][] = useMemo(() => {
    const m = (summary?.by_provider_cost || {}) as Record<string, number>;
    return Object.entries(m).sort((a, b) => b[1] - a[1]);
  }, [summary]);

  return (
    <Section
      title="Cost tracking & budget"
      desc="Spend across paid providers, plus your per-asset web size budget."
      right={
        <span className="chip text-accent">
          <DollarSign size={12} /> total {fmtCost(summary?.total_cost)}
        </span>
      }
    >
      {loading ? (
        <div className="py-8 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Stat label="Total spend" value={fmtCost(summary?.total_cost)} accent />
            <Stat label="Assets" value={String(summary?.total_assets ?? 0)} />
            <Stat label="Jobs running" value={String(summary?.jobs_running ?? 0)} />
            <Stat label="Non-commercial" value={String(summary?.non_commercial_assets ?? 0)} />
          </div>

          <div>
            <div className="label">Cost by provider</div>
            {byProvider.length === 0 ? (
              <p className="text-xs text-muted">No spend recorded yet — local providers are free.</p>
            ) : (
              <div className="rounded-lg border border-line overflow-hidden">
                {byProvider.map(([pid, cost], i) => (
                  <div
                    key={pid}
                    className={cls(
                      "flex items-center justify-between px-3 py-2 text-sm",
                      i % 2 === 0 ? "bg-panel2" : "bg-transparent"
                    )}
                  >
                    <span className="font-mono text-muted truncate">{pid}</span>
                    <span className={cls("font-medium", cost > 0 ? "text-accent" : "text-muted")}>{fmtCost(cost)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-line pt-4">
            <label className="label">Web size budget (KB per optimized asset)</label>
            <div className="flex gap-2 items-center">
              <input
                className="input max-w-[180px]"
                type="number"
                min={0}
                step={100}
                value={budget}
                onChange={(e) => setBudget(parseInt(e.target.value) || 0)}
              />
              <button className="btn-primary" disabled={savingBudget} onClick={saveBudget}>
                {savingBudget ? <Spinner size={14} /> : <Save size={15} />} Save budget
              </button>
            </div>
            <p className="text-[10px] text-muted mt-1">
              The Optimize stage and QA target this ceiling when compressing meshes & textures.
            </p>
          </div>
        </div>
      )}
    </Section>
  );
}

function Stat({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-panel2 p-3">
      <div className="text-[11px] text-muted">{label}</div>
      <div className={cls("text-lg font-semibold mt-0.5", accent ? "text-accent" : "text-text")}>{value}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// page
// ---------------------------------------------------------------------------
function SetupInstallSection() {
  const [tasks, setTasks] = useState<SetupTask[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [log, setLog] = useState("");
  const [needsRestart, setNeedsRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const poll = useRef<number | null>(null);
  const load = () => api.setupTasks().then((r) => setTasks(r.tasks)).catch(() => {});
  useEffect(() => { load(); }, []);
  useEffect(() => () => { if (poll.current) window.clearInterval(poll.current); }, []);

  async function install(t: SetupTask) {
    if (activeId) return;
    setLog(""); setActiveId(t.id);
    const r = await api.setupInstall(t.id).catch(() => ({ ok: false, error: "failed to start" }));
    if (!r.ok) { toast(r.error || "install failed", "danger"); setActiveId(null); return; }
    poll.current = window.setInterval(async () => {
      const s = await api.setupStatus(t.id).catch(() => null);
      if (!s) return;
      setLog(s.log || "");
      if (s.done) {
        if (poll.current) window.clearInterval(poll.current);
        setActiveId(null);
        toast(s.ok ? `${t.name} installed` : `${t.name} failed — see the log`, s.ok ? "ok" : "danger");
        if (s.ok && s.restart) setNeedsRestart(true);
        load();
      }
    }, 1000);
  }
  async function restart() {
    setRestarting(true);
    toast("Restarting the studio backend…", "info");
    await api.sysRestart().catch(() => {});
    const wait = () => api.health().then(() => location.reload()).catch(() => window.setTimeout(wait, 800));
    window.setTimeout(wait, 1500);
  }

  return (
    <Section title="Install engines (one-click)"
      desc="Set up the optional local tools the generators need. Installs run here with a live log; some need a quick restart after (button below)."
      right={
        <div className="flex items-center gap-2">
          <button className="btn-ghost !px-2" onClick={load} title="Re-check what's installed"><RefreshCw size={14} /></button>
          <button className="btn !px-2 text-xs" onClick={restart} disabled={restarting} title="Restart the studio backend"><RotateCcw size={13} /> Restart</button>
        </div>
      }>
      {needsRestart && (
        <div className="mb-3 rounded-lg border border-warn/50 bg-warn/10 p-2.5 flex items-center gap-2 text-xs">
          <AlertTriangle size={14} className="text-warn shrink-0" />
          <span className="flex-1">An install needs a restart to take effect.</span>
          <button className="btn-primary !py-1 !px-3" onClick={restart} disabled={restarting}>{restarting ? "Restarting…" : "Restart now"}</button>
        </div>
      )}
      <div className="space-y-2">
        {tasks.map((t) => (
          <div key={t.id} className={cls("rounded-lg border p-3", t.installed ? "border-ok/40 bg-ok/[0.04]" : "border-line bg-panel2/40")}>
            <div className="flex items-center gap-2">
              <span className="font-medium text-sm">{t.name}</span>
              {t.link && <a href={t.link} target="_blank" rel="noreferrer" className="text-[11px] text-brand hover:underline">docs ↗</a>}
              <div className="ml-auto">
                {t.installed ? (
                  <span className="chip text-ok border-ok/50"><Check size={11} /> Installed</span>
                ) : activeId === t.id ? (
                  <span className="chip inline-flex items-center gap-1"><Spinner size={11} /> Installing…</span>
                ) : (
                  <button className="btn-primary !py-1 !px-3 text-xs" disabled={!!activeId} onClick={() => install(t)}>
                    <Download size={13} /> Install
                  </button>
                )}
              </div>
            </div>
            <div className="text-[11px] text-muted mt-1 leading-snug">{t.desc}</div>
            {activeId === t.id && (
              <pre className="mt-2 max-h-48 overflow-auto rounded bg-bg border border-line p-2 text-[11px] font-mono whitespace-pre-wrap text-muted">{log || "starting…"}</pre>
            )}
          </div>
        ))}
      </div>
    </Section>
  );
}

function genBadge(g: Generator) {
  const label = g.status_label || (g.installed ? "Installed" : "Not installed");
  const tone = g.installed ? "text-ok border-ok/50"
    : /saved|up |available/i.test(label) ? "text-warn border-warn/50"
    : "text-muted/70";
  return (
    <span className={cls("chip shrink-0 ml-auto", tone)} title={g.detail || ""}>
      {g.installed && <Check size={10} />} {label}
    </span>
  );
}

function GeneratorsCatalogSection() {
  const [gens, setGens] = useState<Generator[]>([]);
  const [comfy, setComfy] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = () => {
    setLoading(true);
    api.comfyCatalog().then((r) => { setGens(r.generators); setComfy(!!r.comfyui); }).catch(() => {}).finally(() => setLoading(false));
  };
  useEffect(load, []);
  const groups: [string, ("2d" | "3d" | "splat")[]][] = [
    ["3D models", ["3d", "splat"]],
    ["2D image models", ["2d"]],
  ];
  return (
    <Section title="Local generators (ComfyUI)"
      desc="Free 2D/3D models you run through your own ComfyUI. Native engines (e.g. TripoSR) show Installed automatically; ComfyUI models are Installed once their workflow is saved as data/comfy_workflows/<id>.json and ComfyUI is running."
      right={
        <div className="flex items-center gap-2">
          <span className={cls("chip", comfy ? "text-ok border-ok/50" : "text-muted")}>ComfyUI {comfy ? "running" : "off"}</span>
          <button className="btn-ghost !px-2" onClick={load} title="Re-check what's installed"><RefreshCw size={14} /></button>
        </div>
      }>
      {loading ? (
        <Spinner />
      ) : gens.length === 0 ? (
        <Empty icon={<Boxes size={22} />} label="catalog unavailable" />
      ) : (
        groups.map(([label, kinds]) => (
          <div key={label} className="mb-4 last:mb-0">
            <div className="text-xs font-semibold text-muted uppercase tracking-wide mb-2">{label}</div>
            <div className="grid sm:grid-cols-2 gap-2">
              {gens.filter((g) => kinds.includes(g.kind)).map((g) => (
                <div key={g.id} className={cls("rounded-lg border p-3", g.installed ? "border-ok/40 bg-ok/[0.04]" : "border-line bg-panel2/40")}>
                  <div className="flex items-center gap-2">
                    <Boxes size={14} className={cls("shrink-0", g.installed ? "text-ok" : "text-brand")} />
                    <span className="font-medium text-sm truncate" title={g.name}>{g.name}</span>
                    {genBadge(g)}
                  </div>
                  <div className="text-[11px] text-muted mt-1 leading-snug">{g.notes}</div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="chip" title="VRAM fit">{g.vram}</span>
                    <span className="chip" title="license">{g.license}</span>
                    {!g.installed && <span className="chip font-mono text-[10px]" title="save your workflow under this filename">{g.id}.json</span>}
                    <a href={g.homepage} target="_blank" rel="noreferrer"
                      className="chip hover:border-brand hover:text-brand ml-auto">install / docs ↗</a>
                  </div>
                  <div className="text-[10px] text-muted/70 mt-1.5 truncate" title={g.node}>ComfyUI node: {g.node}</div>
                </div>
              ))}
            </div>
          </div>
        ))
      )}
    </Section>
  );
}

function AppearanceSection() {
  const theme = useStore((s) => s.theme);
  const setTheme = useStore((s) => s.setTheme);
  const showStatusBar = useStore((s) => s.showStatusBar);
  const setShowStatusBar = useStore((s) => s.setShowStatusBar);
  return (
    <Section title="Appearance" desc="Theme and chrome for the whole studio.">
      <div className="max-w-xs">
        <label className="label flex items-center gap-1.5"><Palette size={12} /> Theme</label>
        <select className="input" value={theme} onChange={(e) => setTheme(e.target.value as any)}>
          {THEMES.map((t) => (<option key={t.id} value={t.id}>{t.label}</option>))}
        </select>
      </div>
      <label className="flex items-center gap-2 cursor-pointer select-none mt-3">
        <input type="checkbox" checked={showStatusBar} onChange={(e) => setShowStatusBar(e.target.checked)} />
        <span className="text-sm">Show the bottom status bar (CPU / GPU / RAM / disk)</span>
      </label>
    </Section>
  );
}

// A left rail instead of one long scroll: the settings page had nine stacked cards and
// finding anything meant scrolling past all of them.
const PANES: { id: string; label: string; icon: React.ReactNode; render: () => React.ReactNode }[] = [
  {
    id: "general", label: "General", icon: <SlidersHorizontal size={14} />,
    render: () => (<><AppearanceSection /><ToolsSection /></>),
  },
  {
    id: "models", label: "Models", icon: <Boxes size={14} />,
    render: () => (<><ChatModelsSection /><ApiKeysSection /></>),
  },
  {
    id: "plugins", label: "Plugins", icon: <Puzzle size={14} />,
    render: () => <PluginsSection />,
  },
  {
    id: "generation", label: "Asset engines", icon: <Sparkles size={14} />,
    render: () => (<><DefaultProvidersSection /><SetupInstallSection /><GeneratorsCatalogSection /></>),
  },
  {
    id: "providers", label: "Custom engines", icon: <Server size={14} />,
    render: () => (<><CustomProvidersSection /><ProvidersOverviewSection /></>),
  },
  {
    id: "cost", label: "Cost", icon: <DollarSign size={14} />,
    render: () => <CostSection />,
  },
];

export default function Settings() {
  const [pane, setPane] = useState(() => {
    try { return localStorage.getItem("settings-pane") || "general"; } catch { return "general"; }
  });
  const cur = PANES.find((p) => p.id === pane) || PANES[0];
  const pick = (id: string) => {
    setPane(id);
    try { localStorage.setItem("settings-pane", id); } catch { /* ignore */ }
  };

  return (
    <div className="max-w-6xl mx-auto pb-12">
      <div className="mb-4">
        <h2 className="text-lg font-semibold flex items-center gap-2">
          <SettingsIcon size={18} className="text-brand" /> Settings
        </h2>
      </div>
      <div className="flex gap-5 items-start">
        <nav className="w-44 shrink-0 sticky top-4 space-y-0.5">
          {PANES.map((p) => (
            <button key={p.id} onClick={() => pick(p.id)}
              className={cls("w-full text-left px-3 py-2 rounded-lg text-sm flex items-center gap-2 transition-colors",
                p.id === cur.id ? "bg-panel2 text-text font-medium" : "text-muted hover:text-text hover:bg-panel2/50")}>
              <span className={p.id === cur.id ? "text-brand" : ""}>{p.icon}</span>
              {p.label}
            </button>
          ))}
        </nav>
        <div className="flex-1 min-w-0 space-y-5">{cur.render()}</div>
      </div>
    </div>
  );
}
