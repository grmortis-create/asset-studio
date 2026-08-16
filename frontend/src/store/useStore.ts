import { create } from "zustand";
import type { Asset, Job, SystemStats, WSEvent } from "../types";
import { applyTheme, getStoredTheme, ThemeId } from "../theme";

export type TabId =
  | "dashboard"
  | "mission"
  | "workspace"
  | "workflows"
  | "chat"
  | "plans"
  | "image"
  | "studio2d"
  | "studio3d"
  | "texture"
  | "rig"
  | "pipeline"
  | "catalog"
  | "jobs"
  | "compare"
  | "servers"
  | "settings";

export interface Toast {
  id: number;
  kind: "info" | "ok" | "warn" | "danger";
  message: string;
}

interface AppState {
  tab: TabId;
  setTab: (t: TabId) => void;

  // when set, the Workspace tab should select this project path on mount
  workspaceTarget: string | null;
  // a file clicked in a chat feed → the Workspace opens it in an editor tab on the right
  fileTarget: { path: string; projectId?: string; nonce: number } | null;
  openFileInWorkspace: (path: string, projectId?: string) => void;
  clearFileTarget: () => void;
  openInWorkspace: (path: string) => void;
  clearWorkspaceTarget: () => void;

  // cross-pane signal: jump the Claude feed to a specific prompt (Prompt History → feed)
  feedJump: { id: string; key: string; nonce: number } | null;
  jumpToPrompt: (id: string, key: string) => void;

  theme: ThemeId;
  setTheme: (t: ThemeId) => void;

  missionFont: number; // px size for the Mission Control feed text only
  setMissionFont: (n: number) => void;

  wsFont: number; // px size for the Workspace Claude feed text only
  setWsFont: (n: number) => void;

  showStatusBar: boolean; // bottom CPU/GPU/RAM bar visibility
  setShowStatusBar: (b: boolean) => void;

  wsConnected: boolean;
  setWsConnected: (b: boolean) => void;

  stats: SystemStats | null;
  jobs: Record<string, Job>;        // live/known jobs by id
  recentAssets: Asset[];            // newest asset_created first
  agentRuns: Record<string, any>;
  // live Claude-session state pushed over WS per project (SessionFeed renders from this
  // the instant it arrives; `at` lets consumers detect a stale/broken push and fall back)
  ccLive: Record<string, { state: any; at: number }>;

  toasts: Toast[];
  toast: (message: string, kind?: Toast["kind"]) => void;
  dismissToast: (id: number) => void;

  handleEvent: (ev: WSEvent) => void;
  upsertJob: (job: Job) => void;

  // per-project in-flight chat messages (persist across workspace/tab switches)
  inflight: Record<string, { full: string; images: string[] }[]>;
  pushInflight: (pid: string, m: { full: string; images: string[] }) => void;
  dropInflight: (pid: string, m: { full: string; images: string[] }) => void;
  clearInflight: (pid: string) => void;

  // Settings → Plugins. null = not fetched yet, which must read as "show everything":
  // hiding tabs for the first moment of every launch would flash the whole nav bar.
  enabledTabs: TabId[] | null;
  setEnabledTabs: (t: TabId[]) => void;
  loadPlugins: () => Promise<void>;
}

let toastSeq = 1;

const TAB_SLUGS: TabId[] = [
  "dashboard", "mission", "workspace", "workflows", "chat", "plans", "image", "studio2d", "studio3d", "texture", "rig",
  "pipeline", "catalog", "jobs", "compare", "servers", "settings",
];
// Last known plugin state, so a reload paints the right tabs immediately instead of
// showing a disabled tab until the fetch lands.
const TABS_LS = "studio-enabled-tabs";
function cachedTabs(): TabId[] | null {
  try {
    const raw = localStorage.getItem(TABS_LS);
    if (!raw) return null;
    const ids = JSON.parse(raw) as string[];
    return Array.isArray(ids) && ids.length ? (ids.filter((i) => TAB_SLUGS.includes(i as TabId)) as TabId[]) : null;
  } catch { return null; }
}
export function tabFromPath(): TabId {
  if (typeof location === "undefined") return "dashboard";
  const p = location.pathname.replace(/^\/+/, "").split("/")[0];
  return (TAB_SLUGS.includes(p as TabId) ? p : "dashboard") as TabId;
}

export const useStore = create<AppState>((set, get) => ({
  tab: tabFromPath(),
  setTab: (t) => {
    set({ tab: t });
    const path = t === "dashboard" ? "/" : "/" + t;
    if (typeof history !== "undefined" && location.pathname !== path) {
      history.pushState({}, "", path);
    }
  },

  workspaceTarget: null,
  openInWorkspace: (path) => {
    try { localStorage.setItem("ws-root", path); } catch { /* ignore */ }
    set({ workspaceTarget: path });
    get().setTab("workspace");
  },
  clearWorkspaceTarget: () => set({ workspaceTarget: null }),

  fileTarget: null,
  openFileInWorkspace: (path, projectId) => {
    set((s) => ({ fileTarget: { path, projectId, nonce: (s.fileTarget?.nonce || 0) + 1 } }));
    get().setTab("workspace");
  },
  clearFileTarget: () => set({ fileTarget: null }),

  feedJump: null,
  jumpToPrompt: (id, key) => set((s) => ({ feedJump: { id, key, nonce: (s.feedJump?.nonce || 0) + 1 } })),

  enabledTabs: cachedTabs(),
  setEnabledTabs: (t) => {
    try { localStorage.setItem(TABS_LS, JSON.stringify(t)); } catch { /* ignore */ }
    set({ enabledTabs: t });
    // Standing on a tab that was just turned off would leave a blank window.
    const cur = get().tab;
    if (!t.includes(cur)) get().setTab("workspace");
  },
  loadPlugins: async () => {
    try {
      const { api } = await import("../api/client");
      const r = await api.plugins();
      get().setEnabledTabs(r.plugins.filter((p) => p.kind === "tab" && p.enabled).map((p) => p.id as TabId));
    } catch { /* backend not up yet — the cached list stands */ }
  },

  theme: getStoredTheme(),
  setTheme: (t) => {
    applyTheme(t);
    set({ theme: t });
  },

  missionFont: Math.min(26, Math.max(9, Number(localStorage.getItem("mc-font")) || 12)),
  setMissionFont: (n) => {
    const v = Math.min(26, Math.max(9, Math.round(n)));
    try { localStorage.setItem("mc-font", String(v)); } catch { /* ignore */ }
    set({ missionFont: v });
  },

  wsFont: Math.min(26, Math.max(9, Number(localStorage.getItem("ws-font")) || 13)),
  setWsFont: (n) => {
    const v = Math.min(26, Math.max(9, Math.round(n)));
    try { localStorage.setItem("ws-font", String(v)); } catch { /* ignore */ }
    set({ wsFont: v });
  },

  showStatusBar: localStorage.getItem("show-statusbar") !== "0",
  setShowStatusBar: (b) => {
    try { localStorage.setItem("show-statusbar", b ? "1" : "0"); } catch { /* ignore */ }
    set({ showStatusBar: b });
  },

  wsConnected: false,
  setWsConnected: (b) => set({ wsConnected: b }),

  stats: null,
  jobs: {},
  recentAssets: [],
  agentRuns: {},
  ccLive: {},

  toasts: [],
  toast: (message, kind = "info") => {
    const id = toastSeq++;
    set((s) => ({ toasts: [...s.toasts, { id, kind, message }] }));
    setTimeout(() => get().dismissToast(id), 4200);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  upsertJob: (job) => set((s) => ({ jobs: { ...s.jobs, [job.id]: job } })),

  inflight: {},
  pushInflight: (pid, m) => set((s) => ({ inflight: { ...s.inflight, [pid]: [...(s.inflight[pid] || []), m] } })),
  dropInflight: (pid, m) => set((s) => ({ inflight: { ...s.inflight, [pid]: (s.inflight[pid] || []).filter((x) => x !== m) } })),
  clearInflight: (pid) => set((s) => ({ inflight: { ...s.inflight, [pid]: [] } })),

  handleEvent: (ev) => {
    const s = get();
    switch (ev.type) {
      case "stats":
        if (ev.data) set({ stats: ev.data as SystemStats });
        break;
      case "job_update": {
        if (!ev.job_id) break;
        const prev = s.jobs[ev.job_id];
        const merged: Job = {
          ...(ev.job || prev || ({} as Job)),
          ...(prev || {}),
          ...(ev.job || {}),
          id: ev.job_id,
          status: (ev.status as any) ?? ev.job?.status ?? prev?.status ?? "running",
          progress: ev.progress ?? ev.job?.progress ?? prev?.progress ?? 0,
          step: ev.step ?? ev.job?.step ?? prev?.step ?? "",
          eta_seconds: ev.eta_seconds ?? ev.job?.eta_seconds ?? prev?.eta_seconds ?? null,
        };
        set({ jobs: { ...s.jobs, [ev.job_id]: merged } });
        break;
      }
      case "job_log": {
        if (!ev.job_id) break;
        const prev = s.jobs[ev.job_id];
        if (prev)
          set({
            jobs: {
              ...s.jobs,
              [ev.job_id]: { ...prev, logs: [...(prev.logs || []), ev.message || ""] },
            },
          });
        break;
      }
      case "asset_created": {
        if (ev.asset) {
          set({ recentAssets: [ev.asset, ...s.recentAssets].slice(0, 60) });
          get().toast(`New ${ev.asset.type}: ${ev.asset.name}`, "ok");
        }
        break;
      }
      case "agent_update": {
        const d = ev.data || {};
        if (d.run_id)
          set({ agentRuns: { ...s.agentRuns, [d.run_id]: { ...s.agentRuns[d.run_id], ...d } } });
        break;
      }
      case "cc_live": {
        const d = ev.data || {};
        if (d.project_id)
          set({ ccLive: { ...s.ccLive, [d.project_id]: { state: d, at: Date.now() } } });
        break;
      }
      default:
        break;
    }
  },
}));

// selector helpers
export const activeJobs = (jobs: Record<string, Job>) =>
  Object.values(jobs)
    .filter((j) => j.status === "queued" || j.status === "running")
    .sort((a, b) => b.created_at - a.created_at);
