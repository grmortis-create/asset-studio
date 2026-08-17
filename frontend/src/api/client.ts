// Typed REST client. Uses relative URLs so it works via the Vite proxy (dev),
// the FastAPI-served build, and inside Electron (which loads the backend origin).
import type {
  EntryInfo,
  AgentRun,
  Asset,
  ChatProvider,
  ChatProviderInput,
  Job,
  JobRequest,
  KeyInfo,
  MissionOverview,
  PlanInfo,
  PluginInfo,
  ProviderInfo,
  ServiceStatus,
  StageType,
  SystemStats,
  WorkflowRun,
  WorkflowDetail,
  WorkflowAgentEvent,
} from "../types";

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const j = await res.json();
      detail = j.detail || JSON.stringify(j);
    } catch {
      /* ignore */
    }
    throw new Error(`${res.status} ${detail}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const fileUrl = (path: string) => `/api/file?path=${encodeURIComponent(path)}`;
export const assetFileUrl = (id: string) => `/api/assets/${id}/file`;
export const assetPreviewUrl = (id: string) => `/api/assets/${id}/preview`;

export const api = {
  // system
  systemStats: () => req<SystemStats>("/api/system/stats"),
  systemInfo: () => req<any>("/api/system/info"),
  health: () => req<any>("/api/health"),
  sysVersion: () => req<{ version: string; build: string }>("/api/system/version"),
  sysRestart: () => req<{ ok: boolean; restarting: boolean }>("/api/system/restart", { method: "POST" }),

  // in-app installer
  setupTasks: () => req<{ tasks: import("../types").SetupTask[] }>("/api/setup/tasks"),
  setupInstall: (id: string) => req<{ ok: boolean; started?: boolean; error?: string }>(`/api/setup/install/${encodeURIComponent(id)}`, { method: "POST" }),
  setupStatus: (id: string) => req<{ running: boolean; log: string; done: boolean; ok: boolean; restart: boolean }>(`/api/setup/status/${encodeURIComponent(id)}`),

  // providers
  providers: (stage?: StageType) =>
    req<ProviderInfo[]>(`/api/providers${stage ? `?stage=${stage}` : ""}`),
  provider: (id: string) => req<ProviderInfo>(`/api/providers/${id}`),
  reloadProviders: () => req<any>("/api/providers/reload", { method: "POST" }),
  loadErrors: () => req<Record<string, string>>("/api/providers/errors"),
  comfyCatalog: () => req<{ generators: import("../types").Generator[]; comfyui: boolean }>("/api/providers/comfy-catalog"),
  skillsList: (projectId = "") => req<{ skills: import("../types").Skill[] }>(`/api/skills${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ""}`),
  skillToggle: (id: string, enabled: boolean) => req<{ ok: boolean; id: string; enabled: boolean; state: string }>(`/api/skills/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ enabled }) }),
  listCustom: () => req<any[]>("/api/providers/custom/list"),
  upsertCustom: (spec: any) =>
    req<any>("/api/providers/custom", { method: "POST", body: JSON.stringify(spec) }),
  deleteCustom: (id: string) =>
    req<any>(`/api/providers/custom/${id}`, { method: "DELETE" }),

  // jobs
  submitJob: (r: JobRequest) =>
    req<Job>("/api/jobs", { method: "POST", body: JSON.stringify(r) }),
  jobs: (status?: string, limit = 100) =>
    req<Job[]>(`/api/jobs?limit=${limit}${status ? `&status=${status}` : ""}`),
  job: (id: string) => req<Job>(`/api/jobs/${id}`),
  cancelJob: (id: string) => req<any>(`/api/jobs/${id}/cancel`, { method: "POST" }),
  pipeline: (body: any) =>
    req<any>("/api/pipeline", { method: "POST", body: JSON.stringify(body) }),

  // catalog
  assets: (q: Partial<{ stage: string; target_game: string; tag: string; search: string; limit: number }> = {}) => {
    const p = new URLSearchParams();
    Object.entries(q).forEach(([k, v]) => v != null && v !== "" && p.set(k, String(v)));
    return req<Asset[]>(`/api/assets?${p.toString()}`);
  },
  asset: (id: string) => req<Asset>(`/api/assets/${id}`),
  patchAsset: (id: string, patch: any) =>
    req<Asset>(`/api/assets/${id}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteAsset: (id: string, deleteFile = false) =>
    req<any>(`/api/assets/${id}?delete_file=${deleteFile}`, { method: "DELETE" }),
  catalogSummary: () => req<any>("/api/catalog/summary"),

  // settings + keys
  settings: () => req<any>("/api/settings"),
  updateSettings: (patch: any) =>
    req<any>("/api/settings", { method: "PUT", body: JSON.stringify({ patch }) }),
  graphifyStatus: () =>
    req<{ available: boolean; installing: boolean; error: string; venv: string }>("/api/graphify/status"),
  graphifyPrebuild: (path: string) =>
    req<{ scheduled: boolean }>("/api/graphify/prebuild", { method: "POST", body: JSON.stringify({ path }) }),
  wsOpenBrowser: (path: string) =>
    req<{ ok: boolean; url: string; browser: string; error?: string; entry?: string;
          live?: boolean; stale?: boolean; dev_script?: string }>("/api/workspace/open-browser",
      { method: "POST", body: JSON.stringify({ path }) }),
  wsPreviewUrl: (path: string) =>
    req<{ url: string }>(`/api/workspace/preview-url?path=${encodeURIComponent(path)}`),
  // every page in a project that could BE the app, best first — the localhost menu
  wsEntries: (path: string) =>
    req<{ entries: EntryInfo[] }>(`/api/workspace/entries?path=${encodeURIComponent(path)}`),
  wsOpenUrl: (url: string) =>
    req<{ ok: boolean; url: string; browser: string; error?: string }>("/api/workspace/open-url",
      { method: "POST", body: JSON.stringify({ url }) }),
  wsStartDev: (path: string) =>
    req<{ ok: boolean; url?: string; script?: string; error?: string; log?: string[] }>(
      "/api/workspace/dev-server", { method: "POST", body: JSON.stringify({ path }) }),
  // output tokens per second: live for the current turn + every finished turn by model/effort
  missionSpeed: (projectId: string, allProjects = false) =>
    req<{
      live: { working: boolean; tps: number; tokens: number; gen_s: number; elapsed: number; model: string };
      by_model: { model: string; effort: string; turns: number; tokens: number; gen_s: number; tps: number; best: number }[];
      recent: { ts: number; model_short: string; effort: string; tokens: number; gen_s: number; wall_s: number; tps: number; wall_tps: number }[];
      turns: number;
    }>(`/api/mission/projects/${encodeURIComponent(projectId)}/speed${allProjects ? "?all_projects=true" : ""}`),
  missionTodos: (projectId: string) =>
    req<{ todos: { content: string; status: string; active_form: string }[]; ts?: string; done: number; total: number }>(
      `/api/mission/projects/${encodeURIComponent(projectId)}/todos`),
  outputStyles: () =>
    req<{ active: string; styles: { id: string; name: string; description: string; bundled: boolean; words: number }[] }>("/api/output-styles"),
  autolearnStatus: () =>
    req<{ enabled: boolean; pending: number; skills_written: number; scanning: boolean; distilling: boolean;
          llm: { available: boolean; installing: boolean; error: string; model_pct: number; step: string } }>("/api/autolearn/status"),
  autolearnRun: () => req<{ started: boolean }>("/api/autolearn/run", { method: "POST" }),
  wsRenameRoot: (path: string, name: string) =>
    req<{ ok: boolean; id: string; name: string; path: string; old_path: string; migrated_sessions: number }>(
      "/api/workspace/rename-root", { method: "POST", body: JSON.stringify({ path, name }) }),
  claudeLimits: () =>
    req<{ ok: boolean; stale?: boolean; error?: string;
          limits: { kind: string; label: string; model: string; percent: number; resets_at: string }[] }>(
      "/api/auth/claude/limits"),
  // voice input (local Whisper) — status/enable are JSON; transcribe is multipart (raw fetch).
  voiceStatus: () =>
    req<{ installed: boolean; installing: boolean; install_error: string; ready: boolean; loading: boolean; device: string; model: string; worker_error: string; task: string }>("/api/voice/status"),
  voiceEnable: () => req<any>("/api/voice/enable", { method: "POST" }),
  voiceTranscribe: async (blob: Blob, task: string) => {
    const fd = new FormData();
    fd.append("audio", blob, "audio.webm");
    fd.append("task", task);
    const res = await fetch("/api/voice/transcribe", { method: "POST", body: fd });
    return res.json() as Promise<{ text?: string; language?: string; error?: string }>;
  },
  keys: () => req<{ backend: string; keys: KeyInfo[] }>("/api/keys"),
  setKey: (name: string, value: string) =>
    req<any>(`/api/keys/${name}`, { method: "PUT", body: JSON.stringify({ value }) }),
  deleteKey: (name: string) => req<any>(`/api/keys/${name}`, { method: "DELETE" }),

  // plugins — every optional tab / background helper, on or off
  plugins: () => req<{ plugins: PluginInfo[] }>("/api/plugins"),
  setPlugins: (patch: Record<string, boolean>) =>
    req<{ plugins: PluginInfo[]; applied: any }>("/api/plugins", { method: "PUT", body: JSON.stringify({ patch }) }),

  // chat providers — any model, in the workspace, like Claude
  chatProviders: () =>
    req<{ providers: ChatProvider[]; presets: ChatProvider[]; protocols: string[] }>("/api/chat-providers"),
  createChatProvider: (p: ChatProviderInput) =>
    req<ChatProvider>("/api/chat-providers", { method: "POST", body: JSON.stringify(p) }),
  updateChatProvider: (id: string, p: ChatProviderInput) =>
    req<ChatProvider>(`/api/chat-providers/${id}`, { method: "PUT", body: JSON.stringify(p) }),
  deleteChatProvider: (id: string) => req<any>(`/api/chat-providers/${id}`, { method: "DELETE" }),
  chatProviderModels: (id: string) =>
    req<{ ok: boolean; models: string[]; error?: string }>(`/api/chat-providers/${id}/models`),
  testChatProvider: (id: string) =>
    req<{ ok: boolean; model?: string; reply?: string; error?: string }>(
      `/api/chat-providers/${id}/test`, { method: "POST" }),

  // plans written in plan mode
  plans: () => req<{ plans: PlanInfo[] }>("/api/plans"),
  planFile: (file: string) => req<{ file: string; text: string }>(`/api/plans/file?file=${encodeURIComponent(file)}`),
  deletePlan: (file: string) => req<any>("/api/plans/delete", { method: "POST", body: JSON.stringify({ file }) }),

  // local servers (model backends the studio can launch)
  services: () => req<ServiceStatus[]>("/api/services"),
  serviceForProvider: (providerId: string) =>
    req<{ service: ServiceStatus | null }>(`/api/services/for-provider/${providerId}`),
  startService: (id: string, wait = true, timeout = 90) =>
    req<ServiceStatus>(`/api/services/${id}/start?wait=${wait}&timeout=${timeout}`, { method: "POST" }),
  stopService: (id: string) => req<ServiceStatus>(`/api/services/${id}/stop`, { method: "POST" }),
  startAllServices: (wait = true) =>
    req<ServiceStatus[]>(`/api/services/start-all?wait=${wait}`, { method: "POST" }),
  serviceLogs: (id: string) => req<{ id: string; log: string }>(`/api/services/${id}/logs`),
  updateService: (id: string, patch: any) =>
    req<ServiceStatus>(`/api/services/${id}`, { method: "PUT", body: JSON.stringify(patch) }),

  // workspace (file explorer / editor)
  wsRoots: () => req<import("../types").WorkspaceRoot[]>("/api/workspace/roots"),
  wsTree: (path: string) =>
    req<{ path: string; entries: import("../types").TreeEntry[] }>(`/api/workspace/tree?path=${encodeURIComponent(path)}`),
  wsFile: (path: string) => req<import("../types").FileResult>(`/api/workspace/file?path=${encodeURIComponent(path)}`),
  wsStat: (path: string) => req<{ path: string; mtime: number; size: number }>(`/api/workspace/stat?path=${encodeURIComponent(path)}`),
  wsChanges: (root: string, since: number) =>
    req<{ version: number; paths: string[] }>(`/api/workspace/changes?root=${encodeURIComponent(root)}&since=${since}`),
  wsSearch: (root: string, q: string, limit = 30) =>
    req<{ root: string; entries: import("../types").SearchEntry[] }>(`/api/workspace/search?root=${encodeURIComponent(root)}&q=${encodeURIComponent(q)}&limit=${limit}`),
  // `root` is the project the path was written in. Pass it whenever the path may be relative or a
  // bare name — otherwise a name that several open projects share resolves to the wrong one.
  wsRaw: (path: string, root = "") =>
    `/api/workspace/raw?path=${encodeURIComponent(path)}${root ? `&root=${encodeURIComponent(root)}` : ""}`,
  // .obj/.stl/.ply converted to GLB server-side so the 3D view can render them
  wsModel: (path: string) => `/api/workspace/model?path=${encodeURIComponent(path)}`,
  wsWrite: (path: string, text: string) =>
    req<{ path: string; size: number; mtime: number; ok: boolean }>("/api/workspace/file", { method: "PUT", body: JSON.stringify({ path, text }) }),
  wsMkdir: (path: string) => req<any>("/api/workspace/mkdir", { method: "POST", body: JSON.stringify({ path }) }),
  wsNewFile: (path: string) => req<any>("/api/workspace/newfile", { method: "POST", body: JSON.stringify({ path }) }),
  wsDelete: (path: string) => req<any>("/api/workspace/delete", { method: "POST", body: JSON.stringify({ path }) }),
  wsNewProject: (parent: string, name: string) =>
    req<import("../types").WorkspaceRoot & { ok: boolean }>("/api/workspace/new-project", { method: "POST", body: JSON.stringify({ parent, name }) }),
  wsAddRoot: (path: string) =>
    req<import("../types").WorkspaceRoot & { ok: boolean }>("/api/workspace/add-root", { method: "POST", body: JSON.stringify({ path }) }),
  wsRemoveRoot: (path: string) =>
    req<any>("/api/workspace/remove-root", { method: "POST", body: JSON.stringify({ path }) }),
  wsUploadImage: async (projectPath: string, blob: Blob, filename = "paste.png") => {
    const fd = new FormData();
    fd.append("project_path", projectPath);
    fd.append("file", blob, filename);
    const res = await fetch("/api/workspace/upload-image", { method: "POST", body: fd });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    return res.json() as Promise<{ path: string; ok: boolean }>;
  },
  wsRename: (path: string, name: string) =>
    req<{ ok: boolean; path: string; name: string }>("/api/workspace/rename", { method: "POST", body: JSON.stringify({ path, name }) }),
  wsMove: (path: string, destDir: string) =>
    req<{ ok: boolean; path: string }>("/api/workspace/move", { method: "POST", body: JSON.stringify({ path, dest_dir: destDir }) }),
  wsCopy: (path: string, destDir: string) =>
    req<{ ok: boolean; path: string; name: string }>("/api/workspace/copy", { method: "POST", body: JSON.stringify({ path, dest_dir: destDir }) }),
  // where a chat link actually points (for "copy full path") — same resolver as the thumbnail
  wsResolve: (path: string, root = "") =>
    req<{ path: string }>(`/api/workspace/resolve?path=${encodeURIComponent(path)}${root ? `&root=${encodeURIComponent(root)}` : ""}`),
  wsReveal: (path: string, root = "") =>
    req<{ ok: boolean }>("/api/workspace/reveal", { method: "POST", body: JSON.stringify({ path, root }) }),
  wsRun: (path: string) =>
    req<{ ok: boolean; action?: string; url?: string; ext?: string }>("/api/workspace/run", { method: "POST", body: JSON.stringify({ path }) }),
  wsOpen: (path: string, root = "") =>
    req<{ ok: boolean; path?: string }>("/api/workspace/open", { method: "POST", body: JSON.stringify({ path, root }) }),
  wsImport: (src: string, destDir: string) =>
    req<{ ok: boolean; path: string; name: string }>("/api/workspace/import", { method: "POST", body: JSON.stringify({ src, dest_dir: destDir }) }),
  wsUploadFile: async (destDir: string, file: File) => {
    const fd = new FormData();
    fd.append("dest_dir", destDir);
    fd.append("file", file, file.name);
    const res = await fetch("/api/workspace/upload-file", { method: "POST", body: fd });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    return res.json() as Promise<{ ok: boolean; path: string; name: string }>;
  },
  uploadInput: async (file: File) => {
    const fd = new FormData();
    fd.append("file", file, file.name);
    const res = await fetch("/api/uploads/image", { method: "POST", body: fd });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    return res.json() as Promise<{ ok: boolean; path: string; name: string }>;
  },

  // mission control (Claude Code projects)
  mission: (force = false) => req<MissionOverview>(`/api/mission/overview${force ? "?force=true" : ""}`),
  missionOpen: (path: string, target: "vscode" | "folder" = "vscode") =>
    req<any>("/api/mission/open", { method: "POST", body: JSON.stringify({ path, target }) }),
  missionFeed: (projectId: string, limit = 50, session = "", kinds = "") =>
    req<import("../types").FeedResponse>(
      `/api/mission/projects/${encodeURIComponent(projectId)}/feed?limit=${limit}${session ? `&session=${encodeURIComponent(session)}` : ""}${kinds ? `&kinds=${encodeURIComponent(kinds)}` : ""}`
    ),
  missionSessions: (projectId: string) =>
    req<{ id: string; sessions: import("../types").Session[] }>(`/api/mission/projects/${encodeURIComponent(projectId)}/sessions`),
  missionUsage: () => req<import("../types").UsageSummary>("/api/mission/usage"),
  missionContext: (projectId: string) =>
    req<import("../types").ContextInfo>(`/api/mission/projects/${encodeURIComponent(projectId)}/context`),
  claudeStatus: () => req<{ available: boolean; path: string; models: string[]; modes: string[]; efforts: string[]; agents: import("../types").AgentInfo[] }>("/api/mission/claude"),
  missionAgents: () => req<{ agents: import("../types").AgentInfo[] }>("/api/mission/agents"),
  missionSlash: (projectId = "") => req<{ commands: import("../types").SlashCommand[] }>(`/api/mission/slash-commands${projectId ? `?project_id=${encodeURIComponent(projectId)}` : ""}`),
  sessionSend: (projectId: string, body: { message: string; model: string; permission_mode: string; fork: boolean; images?: string[]; effort?: string; thinking?: boolean; agent?: string; new_session?: boolean; session?: string; path?: string; companions?: { id: string; model?: string; effort?: string; permission_mode?: string }[] }) =>
    req<any>(`/api/mission/projects/${encodeURIComponent(projectId)}/send`, { method: "POST", body: JSON.stringify(body) }),
  sessionSending: (projectId: string) =>
    req<{ sending: boolean; pending?: number }>(`/api/mission/projects/${encodeURIComponent(projectId)}/sending`),
  liveStatus: () => req<{ statuses: Record<string, boolean> }>("/api/mission/live-status"),

  // scheduled (delayed) messages
  scheduledList: () => req<{ jobs: import("../types").ScheduledJob[] }>("/api/mission/scheduled"),
  scheduleCreate: (body: { project_id: string; path?: string; root_name?: string; message: string; send_at: number; model?: string; permission_mode?: string; effort?: string; fork?: boolean; thinking?: boolean; agent?: string; new_session?: boolean; session?: string; images?: string[] }) =>
    req<import("../types").ScheduledJob>("/api/mission/scheduled", { method: "POST", body: JSON.stringify(body) }),
  scheduleCancel: (id: string) => req<{ ok: boolean }>(`/api/mission/scheduled/${encodeURIComponent(id)}`, { method: "DELETE" }),
  liveState: (projectId: string) =>
    req<{ working: boolean; tokens: number; activity: string; elapsed: number; text: string; kind: string; compacting: boolean }>(`/api/mission/projects/${encodeURIComponent(projectId)}/live`),

  // --- Ask AI (OpenRouter multi-model chat) ---
  chatKey: () => req<{ has_key: boolean }>("/api/chat/key"),
  chatSetKey: (key: string) => req<{ ok: boolean; has_key: boolean }>("/api/chat/key", { method: "POST", body: JSON.stringify({ key }) }),
  chatModels: (force = false) =>
    req<{ ok: boolean; has_key: boolean; error?: string; models: import("../types").ChatModel[] }>(`/api/chat/models${force ? "?force=true" : ""}`),
  chatConversations: () => req<{ conversations: import("../types").ChatConvo[] }>("/api/chat/conversations"),
  chatNewConversation: (model: string, title = "") =>
    req<import("../types").ChatConvoFull>("/api/chat/conversations", { method: "POST", body: JSON.stringify({ model, title }) }),
  chatGetConversation: (cid: string) => req<import("../types").ChatConvoFull>(`/api/chat/conversations/${encodeURIComponent(cid)}`),
  chatDeleteConversation: (cid: string) => req<{ ok: boolean }>(`/api/chat/conversations/${encodeURIComponent(cid)}`, { method: "DELETE" }),
  chatRenameConversation: (cid: string, title: string) =>
    req<import("../types").ChatConvoFull>(`/api/chat/conversations/${encodeURIComponent(cid)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  chatUpload: async (file: File): Promise<import("../types").ChatAttachment> => {
    const fd = new FormData(); fd.append("file", file);
    const r = await fetch("/api/chat/upload", { method: "POST", body: fd });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || "upload failed");
    return r.json();
  },
  chatFileUrl: (name: string) => `/api/chat/file?name=${encodeURIComponent(name)}`,
  sessionAgentLog: (projectId: string, lines = 120) =>
    req<{ id: string; log: string; sending: boolean }>(`/api/mission/projects/${encodeURIComponent(projectId)}/agent-log?lines=${lines}`),
  sessionCancel: (projectId: string) =>
    req<any>(`/api/mission/projects/${encodeURIComponent(projectId)}/cancel-send`, { method: "POST" }),
  sessionRewind: (projectId: string, body: { uuid: string; message: string; model?: string; permission_mode?: string; fork?: boolean; effort?: string; thinking?: boolean; session?: string; path?: string; restore_files?: boolean }) =>
    req<any>(`/api/mission/projects/${encodeURIComponent(projectId)}/rewind`, { method: "POST", body: JSON.stringify(body) }),

  // checkpoints (review & revert AI edits)
  ckptList: (projectId: string) =>
    req<{ id: string; checkpoints: import("../types").Checkpoint[] }>(`/api/mission/projects/${encodeURIComponent(projectId)}/checkpoints`),
  ckptCreate: (projectId: string, label = "") =>
    req<{ ok: boolean; id?: string; file_count?: number; partial?: boolean; error?: string }>(`/api/mission/projects/${encodeURIComponent(projectId)}/checkpoints`, { method: "POST", body: JSON.stringify({ label }) }),
  ckptDiff: (projectId: string, cid: string) =>
    req<{ ok: boolean; id: string; ts: number; label: string; changed: number; changes: import("../types").CheckpointChange[]; error?: string }>(`/api/mission/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(cid)}/diff`),
  ckptRestore: (projectId: string, cid: string, files?: string[]) =>
    req<{ ok: boolean; restored?: number; files?: string[]; error?: string }>(`/api/mission/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(cid)}/restore`, { method: "POST", body: JSON.stringify({ files: files || null }) }),

  // agent
  agentRun: (goal: any, background = false) =>
    req<AgentRun>(`/api/agent/run?background=${background}`, {
      method: "POST",
      body: JSON.stringify(goal),
    }),
  agentRunStatus: (id: string) => req<AgentRun>(`/api/agent/runs/${id}`),

  // --- Workflows (the Workflow tool's multi-agent runs) ---
  workflows: (limit = 80) =>
    req<{ workflows: WorkflowRun[]; live: number; total: number }>(`/api/workflows?limit=${limit}`),
  workflow: (projectId: string, runId: string) =>
    req<WorkflowDetail>(`/api/workflows/${encodeURIComponent(projectId)}/${encodeURIComponent(runId)}`),
  workflowAgent: (projectId: string, runId: string, agentId: string) =>
    req<{ events: WorkflowAgentEvent[]; file?: string; error?: string; prompt?: string; tokens?: number; toolCalls?: number;
          toolCounts?: { name: string; count: number }[]; files?: { path: string; count: number }[] }>(
      `/api/workflows/${encodeURIComponent(projectId)}/${encodeURIComponent(runId)}/agent/${encodeURIComponent(agentId)}`),

  // --- Claude login state + in-app re-login (when auth fails with a 401) ---
  claudeAuth: () =>
    req<{ ok: boolean; needs_login: boolean; logged_in: boolean; reason: string; source: string; since?: number | null; plan: string; expires_at?: number | null }>("/api/auth/claude"),
  claudeLogin: () =>
    req<{ ok: boolean; error?: string; command?: string }>("/api/auth/claude/login", { method: "POST" }),
  claudeRecheck: () =>
    req<{ ok: boolean; needs_login: boolean; logged_in: boolean; reason: string }>("/api/auth/claude/recheck", { method: "POST" }),
  compare: (body: any) =>
    req<AgentRun>("/api/agent/compare", { method: "POST", body: JSON.stringify(body) }),
};
