import type { LiveWork, WorkspaceRoot } from "../types";
import { AgentMark } from "./ExplorerAgents";
import type { Helper } from "./busyAgents";
import { cls } from "./ui";

/** What is at work this moment, at the top of the Explorer: one row per agent, and one for each
 *  project whose last answer is a question to you. Nothing at work draws nothing. */
export interface RunningRow { root: WorkspaceRoot; agent?: string; colour: string; time: string; doing: string; helpers?: Helper[] }

export const clockOf = (s: number): string => {
  const n = Math.max(0, Math.floor(s));
  if (n < 3600) return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
  return `${Math.floor(n / 3600)}h ${Math.floor((n % 3600) / 60)}m`;
};

/** The agents at work, from the same poll that draws the busy marks. `asks` = waiting on you. */
export function runningRows(p: {
  roots: WorkspaceRoot[]; busy: Record<string, boolean>; agents: Record<string, string[]>;
  work: Record<string, LiveWork>; asks: (id: string) => boolean;
  timeOf: (id: string) => string; colourOf: (agent: string) => string; helpers?: Record<string, Helper[]>;
}): RunningRow[] {
  const out: RunningRow[] = [], waiting: RunningRow[] = [];
  for (const root of p.roots) {
    const agents = p.agents[root.id] || [];
    if (p.busy[root.id] || agents.length) {
      for (const agent of agents.length ? agents : ["claude"]) {
        const w = p.work[`${agent}--${root.id}`] || (p.work[root.id]?.agent === agent ? p.work[root.id] : undefined);
        const helpers = (p.helpers?.[root.id] || []).filter((h) => h.owner === agent);
        out.push({ root, agent, colour: p.colourOf(agent), helpers,
          time: w?.elapsed ? clockOf(w.elapsed) : p.timeOf(root.id), doing: w?.activity || (helpers.length ? "Waits for its agents" : "Working") });
      }
    } else if (p.asks(root.id)) {
      waiting.push({ root, colour: "rgb(var(--c-warn))", time: p.timeOf(root.id), doing: "Asks you a question" });
    }
  }
  return [...out, ...waiting];
}

const nameOf = (id: string) => ({ claude: "Claude", codex: "GPT", river: "DeepSeek" } as Record<string, string>)[id] || id;

/** The jobs an agent gave to other providers: small icons, and a click watches one in its own pane. */
export function HelperMarks({ list, colourOf, onOpen, size = 12 }: {
  list: Helper[]; colourOf?: (agent: string) => string; onOpen?: (h: Helper) => void; size?: number;
}) {
  if (!list.length) return null;
  return (
    <span className="relative z-[1] shrink-0 inline-flex items-center">
      {list.slice(0, 5).map((h, i) => {
        const what = `${nameOf(h.agent)}${h.model ? ` · ${h.model}` : ""}${h.effort && h.effort !== "default" ? ` · ${h.effort}` : ""}`;
        return (
          <button key={h.id || i} type="button" aria-label={`Open the subagent ${what}`}
            title={`Subagent of ${nameOf(h.owner)}: ${what}${h.elapsed ? ` · ${clockOf(h.elapsed)}` : ""}${h.task ? `\n${h.task}` : ""}\nClick to watch it`}
            onClick={(e) => { e.stopPropagation(); onOpen?.(h); }} onKeyDown={(e) => e.stopPropagation()}
            className="grid place-items-center rounded p-[3px] hover:bg-line focus-visible:bg-line animate-pulse hover:animate-none">
            <AgentMark id={h.agent} color={colourOf?.(h.agent)} size={size} />
          </button>
        );
      })}
      {list.length > 5 && <span className="text-[10px] text-muted">+{list.length - 5}</span>}
    </span>
  );
}

export function RunningNow({ rows, activeId, onPick, onContext, onHelper, colourOf }: {
  rows: RunningRow[]; activeId?: string; onHelper?: (h: Helper) => void; colourOf?: (agent: string) => string;
  onPick: (r: RunningRow) => void; onContext: (r: WorkspaceRoot, x: number, y: number) => void;
}) {
  if (!rows.length) return null;
  return (
    <section aria-label="Running now" className="shrink-0 max-h-[38%] overflow-y-auto overflow-x-hidden px-1 pb-1.5 mb-1.5 border-b border-line">
      <div className="px-2 py-1 flex items-center text-[11px] text-muted">
        Running now<span className="ml-auto tabular-nums">{rows.length}</span>
      </div>
      {rows.map((row) => (
        <div key={row.root.path + "|" + (row.agent || "asks")}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); onContext(row.root, e.clientX, e.clientY); }}
          className={cls("relative w-full grid grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-lg px-2 py-1 text-left text-xs hover:bg-panel2",
            activeId === row.root.id && "bg-panel2")}>
          {/* the whole row is one button; the small icons lie above it */}
          <button type="button" className="absolute inset-0 rounded-lg" onClick={() => onPick(row)}
            title={`${row.root.name}\n${row.doing}`} aria-label={`${row.root.name}: ${row.doing}`} />
          {row.agent
            ? <span className="animate-pulse grid place-items-center"><AgentMark id={row.agent} color={row.colour} size={14} /></span>
            : <span className="justify-self-center h-2 w-2 rounded-full" style={{ background: row.colour }} />}
          <span className="flex items-center gap-1 min-w-0">
            <span className="truncate font-medium text-text">{row.root.name}</span>
            <HelperMarks list={row.helpers || []} colourOf={colourOf} onOpen={onHelper} />
          </span>
          <span className="text-[10px] font-mono tabular-nums text-muted">{row.time}</span>
          <span className={cls("col-start-2 col-span-2 truncate text-[11px]", row.agent ? "text-muted" : "text-warn")}>{row.doing}</span>
        </div>
      ))}
    </section>
  );
}
