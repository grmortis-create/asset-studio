// Mirrors backend/asset_studio/models.py — keep in sync.

export type StageType =
  | "image2d"
  | "process2d"
  | "gen3d"
  | "texture"
  | "rig"
  | "optimize"
  | "qa";

export type ProviderKind = "local" | "api";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";
export type AssetType =
  | "image"
  | "model"
  | "texture"
  | "atlas"
  | "animation"
  | "render"
  | "other";

export interface ProviderParam {
  name: string;
  label: string;
  type: "string" | "text" | "int" | "float" | "bool" | "select" | "seed" | "file";
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  description?: string;
  group?: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  stage: StageType;
  kind: ProviderKind;
  requires_key: boolean;
  key_name?: string | null;
  available: boolean;
  available_reason: string;
  description: string;
  license_note: string;
  commercial_ok?: boolean | null;
  cost_hint: string;
  homepage: string;
  params: ProviderParam[];
}

export interface Asset {
  id: string;
  name: string;
  stage: StageType;
  type: AssetType;
  path: string;
  preview_path?: string | null;
  size_bytes: number;
  meta: Record<string, any>;
  tags: string[];
  target_game: string;
  provider_id: string;
  prompt: string;
  seed?: number | null;
  license: string;
  commercial_ok?: boolean | null;
  cost: number;
  job_id?: string | null;
  parent_id?: string | null;
  created_at: number;
}

export interface Job {
  id: string;
  stage: StageType;
  provider_id: string;
  status: JobStatus;
  progress: number;
  step: string;
  eta_seconds?: number | null;
  params: Record<string, any>;
  inputs: string[];
  label: string;
  target_game: string;
  tags: string[];
  outputs: Asset[];
  cost: number;
  error: string;
  error_hint?: string;
  logs: string[];
  created_at: number;
  started_at?: number | null;
  finished_at?: number | null;
}

export interface JobRequest {
  stage: StageType;
  provider_id: string;
  params?: Record<string, any>;
  inputs?: string[];
  label?: string;
  target_game?: string;
  tags?: string[];
}

export interface GPUStat {
  index: number;
  name: string;
  vram_total_mb: number;
  vram_used_mb: number;
  util_percent: number;
  temperature_c?: number | null;
  power_w?: number | null;
}

export interface DiskStat {
  path: string;
  total_gb: number;
  used_gb: number;
  free_gb: number;
  percent: number;
}

export interface SystemStats {
  cpu_percent: number;
  cpu_cores: number;
  ram_total_gb: number;
  ram_used_gb: number;
  ram_percent: number;
  disk?: DiskStat | null;
  gpus: GPUStat[];
  headless_browsers?: number;
  timestamp: number;
}

export interface JudgeResult {
  score: number;
  accept: boolean;
  reasoning: string;
  suggestions: string;
}

export interface AgentIteration {
  index: number;
  provider_id: string;
  job_id?: string | null;
  asset_id?: string | null;
  judge?: JudgeResult | null;
}

export interface AgentRun {
  id: string;
  goal: any;
  status: JobStatus;
  iterations: AgentIteration[];
  best_asset_id?: string | null;
  best_score: number;
  error: string;
  created_at: number;
  finished_at?: number | null;
}

export type WSEventType =
  | "hello"
  | "job_update"
  | "job_log"
  | "asset_created"
  | "stats"
  | "agent_update"
  | "cc_live";

export interface WSEvent {
  type: WSEventType;
  job_id?: string | null;
  status?: JobStatus | null;
  progress?: number | null;
  step?: string | null;
  eta_seconds?: number | null;
  message?: string | null;
  asset?: Asset | null;
  job?: Job | null;
  data?: Record<string, any> | null;
}

export interface KeyInfo {
  name: string;
  label: string;
  present: boolean;
}

export interface ServiceStatus {
  id: string;
  name: string;
  state: "stopped" | "starting" | "running" | "unreachable";
  reachable: boolean;
  managed: boolean;
  pid?: number | null;
  port?: number | null;
  health_url: string;
  command: string;
  cwd: string;
  autostart: boolean;
  configured: boolean;
  powers: string[];
  last_error: string;
  docs: string;
}

// --- Mission Control (Claude Code projects) --------------------------------
export interface CCProject {
  id: string;
  path: string;
  name: string;
  exists: boolean;
  last_activity: number;
  active: boolean;
  sessions: number;
  size_bytes: number;
  cc_version: string;
  git_branch: string;
  git_last_commit: string;
  git_last_commit_rel: string;
  git_dirty: number;
  last_summary: string;
  awaiting_input?: boolean;
  working?: boolean;
  model?: string;
  ctx_used?: number;
  ctx_max?: number;
  ctx_pct?: number;
  ctx_remaining?: number;
  todos_total: number;
  todo_done: number;
  todo_in_progress: string;
  agents_active: number;
  /** spawns made by the MAIN session — i.e. what you actually asked for */
  agents_top?: number;
  /** spawns made BY those agents (children spawning their own children) */
  agents_nested?: number;
  port?: number | null;
  url?: string | null;
}

export interface CCAgent {
  project_id: string;
  project_name: string;
  session: string;
  agent_id: string;
  last_update: number;
  age_seconds: number;
  label: string;
}

export interface CCPort {
  port: number;
  pid: number;
  process: string;
  cwd?: string | null;
  project_id?: string | null;
  project_name?: string | null;
  is_self: boolean;
  url: string;
}

export interface WorkspaceRoot {
  id: string;
  name: string;
  path: string;
  opened?: boolean;
}
export interface TreeEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  skip?: boolean;
}
export interface FileResult {
  path: string;
  /** "model" = .glb/.gltf, rendered by <model-viewer> instead of the code editor */
  kind: "text" | "image" | "binary" | "toobig" | "model";
  text?: string;
  size: number;
  mtime?: number;
  ext?: string;
  /** the editor can offer a live Preview toggle for this file (HTML today) */
  previewable?: boolean;
  /** mesh that isn't glTF (.obj/.stl/.ply) — fetch it via /api/workspace/model, which converts */
  convert?: boolean;
}

export interface FeedDiffLine {
  /** "ctx" = unchanged context around a change; "gap" = elided unchanged lines */
  t: "add" | "del" | "ctx" | "gap";
  s?: string;
  n?: number;   // line number in the OLD file (del / ctx)
  m?: number;   // line number in the NEW file (add / ctx)
}
export interface FeedTodo {
  content: string;
  status: string;
}
export interface FeedEvent {
  kind: "thinking" | "text" | "tool" | "result" | "user" | "question";
  ts: string;
  id?: string;   // transcript uuid (user messages) — used to rewind the conversation here
  /** a /btw side-note delivered mid-turn by the hook (recovered from the attachment entry) */
  btw?: boolean;
  text?: string;
  tool?: string;
  title?: string;
  subtitle?: string;
  command?: string;
  icon?: string;
  ok?: boolean;
  tokens?: number;
  /** the model stopped at its output limit (stop_reason: max_tokens) — the answer really is cut */
  cut?: boolean;
  diff?: { added: number; removed: number; hunks: FeedDiffLine[] };
  todos?: FeedTodo[];
  options?: { label: string; description?: string }[];
}

export interface FeedResponse {
  id: string;
  lines: FeedEvent[];
  /** a /btw written but not yet delivered — shown at once, before the hook consumes it */
  btw_pending?: string;
  working?: boolean;
  tokens?: number;
  agents_active?: number;
  agent?: string;
  agent_log?: string;
  companions?: Record<string, { text: string; ts: number; running: boolean }>;
}

export interface UsageWindow {
  key: string;
  label: string;
  percent: number;
  reset_seconds: number;
  resets_at?: string | null;
}
export interface UsageSummary {
  available: boolean;
  plan?: string;
  windows: UsageWindow[];
  extra_usage?: { enabled: boolean; used_credits?: number | null; monthly_limit?: number | null; currency?: string | null } | null;
  error?: string;
  stale?: boolean;
  source?: string;
  generated_at?: number;
}

export interface ContextInfo {
  model?: string;
  ctx_used?: number;
  ctx_max?: number;
  ctx_pct?: number;
  ctx_remaining?: number;
  just_compacted?: boolean;
  compacting?: boolean;     // a /compact is running right now (can take minutes)
  awaiting_input?: boolean;
  working?: boolean;
  agents_active?: number;
  tokens?: number;
}

export interface AgentInfo {
  id: string;
  name: string;
  color: string;
  available: boolean;
  path: string;
  streams: boolean;
  note: string;
  install_cmd: string;
  install_url: string;
  custom?: boolean;      // added by the user in Settings → Models
  protocol?: string;     // "anthropic" | "openai"
}

// --- plugins: every optional part of the studio, on or off -----------------
export interface PluginInfo {
  id: string;
  kind: "tab" | "service";
  group: string;
  label: string;
  desc: string;
  core: boolean;         // always on — turning it off would lock you out
  enabled: boolean;
  setting: string;       // the settings key a service toggle writes
}

// --- chat providers: any model, in the workspace, like Claude --------------
export interface ChatProvider {
  id: string;
  name: string;
  vendor: string;
  protocol: string;      // "anthropic" = spoken directly | "openai" = through the bridge
  base_url: string;
  models: string[];
  default_model: string;
  context_window: number;   // 0 = unknown, so the agent keeps its safe 200k assumption
  color: string;
  note: string;
  key_url: string;
  preset?: string;
  has_key?: boolean;
  agent_id?: string;
}

export type ChatProviderInput = Omit<ChatProvider, "has_key" | "agent_id"> & { api_key?: string };

// --- localhost: which page in a project IS the app --------------------------
export interface EntryInfo {
  path: string;
  rel: string;           // relative to the project root, e.g. "rot-rush/dist/index.html"
  project: string;       // the folder that owns it, stepped up out of any build dir
  project_name: string;
  score: number;
  mtime: number;
  built: boolean;        // lives in dist/ build/ — runnable statically, but a snapshot
  stale: boolean;        // ...and its source has changed since it was built
  source_mtime: number;
  dev: { url?: string; script?: string };   // a live dev server for this project, if any
}

// --- plans written in plan mode --------------------------------------------
export interface PlanInfo {
  id: string;
  engine: string;        // which agent wrote it (claude / kimi / a custom provider)
  file: string;
  name: string;
  title: string;
  phases: string[];
  mtime: number;
  size: number;
  root: string;          // the workspace it is about, matched by the paths it names
  words: number;
}

export interface SlashCommand {
  name: string;
  desc: string;
  scope: "builtin" | "personal" | "project";
}

export interface SearchEntry {
  name: string;
  path: string;
  rel: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  scope: string;
  enabled: boolean;
  state: string;
  category?: string;
  created?: string;     // display string (frontmatter `created` or file creation time)
  created_ts?: number;  // epoch seconds — used for "newest first" ordering
  updated?: string;
}

export interface SetupTask {
  id: string;
  name: string;
  kind: string;
  desc: string;
  installed: boolean;
  restart: boolean;
  running?: boolean;
  needs_restart?: boolean;
  requires?: string;
  link: string;
}

export interface Generator {
  id: string;
  name: string;
  kind: "2d" | "3d" | "splat";
  license: string;
  vram: string;
  node: string;
  homepage: string;
  notes: string;
  installed?: boolean;
  status_label?: string;
  detail?: string;
}

export interface Session {
  id: string;
  ts: number;
  size: number;
  title: string;
  active: boolean;
}

export interface Checkpoint {
  id: string;
  ts: number;
  label: string;
  kind: string;
  file_count: number;
  partial: boolean;
}

export interface CheckpointChange {
  path: string;
  status: "modified" | "added" | "deleted";
  added: number;
  removed: number;
  hunks: FeedDiffLine[];
}

export interface MissionOverview {
  projects: CCProject[];
  agents: CCAgent[];
  ports: CCPort[];
  counts: {
    projects: number;
    active_projects: number;
    active_agents: number;
    running_servers: number;
  };
  generated_at?: number;
}

export const STAGES: { id: StageType; label: string }[] = [
  { id: "image2d", label: "2D Image" },
  { id: "process2d", label: "2D Process" },
  { id: "gen3d", label: "3D Generate" },
  { id: "texture", label: "Texture" },
  { id: "rig", label: "Rig & Animate" },
  { id: "optimize", label: "Optimize" },
  { id: "qa", label: "QA" },
];

// --- Ask AI (OpenRouter multi-model chat) ---
export interface ChatModel { id: string; name: string; free: boolean; context: number; in_price?: string; out_price?: string; }
export interface ChatConvo { id: string; title: string; model: string; updated: number; messages: number; }
export interface ChatAttachment { name: string; orig: string; kind: string; url: string; }
export interface ChatMessage { role: "user" | "assistant" | "system"; content: string; ts?: number; model?: string; attachments?: ChatAttachment[]; }
export interface ChatConvoFull { id: string; title: string; model: string; created: number; updated: number; messages: ChatMessage[]; }

// --- Workflows (the Workflow tool's multi-agent runs) ---
export type WfState = "running" | "done" | "error" | "queued";
export interface WorkflowPhase {
  index: number; title: string; detail: string;
  agentCount: number; done: number; error: number; running: number;
  state: "pending" | "running" | "done";
}
export interface WorkflowAgent {
  index: number; agentId: string; label: string; phaseIndex: number; phaseTitle: string;
  model: string; state: WfState; rawState: string;
  tokens: number; toolCalls: number; durationMs: number;
  lastTool: string; lastToolSummary: string; promptPreview: string; resultPreview: string;
  startedAt?: number; queuedAt?: number; lastProgressAt?: number; attempt: number;
}
export interface WorkflowRun {
  runId: string; project_id: string; project_name: string; name: string; task: string;
  description: string; status: string; live: boolean; agentCount: number;
  done: number; error: number; running: number; phaseCount: number; curPhase: number;
  totalTokens: number; totalToolCalls: number; durationMs: number; startMs: number; updatedMs: number; errorMsg: string;
}
export interface WorkflowDetail extends WorkflowRun {
  phases: WorkflowPhase[]; agents: WorkflowAgent[]; logs: string[];
  defaultModel: string; scriptName: string; taskFull: string; summary: string; result: string;
}
export interface WorkflowAgentEvent { kind: "thinking" | "text" | "tool"; text: string; tool?: string; verb?: string; }

// --- Scheduled (delayed) messages to Claude Code ---
export interface ScheduledJob {
  id: string; project_id: string; path: string; root_name: string; message: string;
  send_at: number; created_at: number; model: string; permission_mode: string; effort: string;
  fork: boolean; thinking: boolean; agent: string; new_session: boolean; session: string;
  images: string[]; status: "pending" | "sending" | "sent" | "failed"; error: string; sent_at?: number | null;
}
