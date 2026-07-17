import { useEffect } from "react";
import { Activity, ChevronDown, Cpu, Globe, HardDrive, MemoryStick, Wifi, WifiOff, Zap } from "lucide-react";
import { api } from "../api/client";
import { activeJobs, useStore } from "../store/useStore";
import { cls } from "./ui";

// Persistent bottom bar: GPU/VRAM, CPU, RAM, disk, WS link, active jobs.
export default function StatusBar() {
  const { stats, wsConnected, jobs, setShowStatusBar } = useStore();
  const running = activeJobs(jobs).length;

  // fallback polling if WS stats are not arriving
  useEffect(() => {
    const id = setInterval(async () => {
      if (document.hidden) return;
      if (!useStore.getState().stats) {
        try {
          useStore.setState({ stats: await api.systemStats() });
        } catch {
          /* ignore */
        }
      }
    }, 3000);
    return () => clearInterval(id);
  }, []);

  const gpu = stats?.gpus?.[0];

  return (
    <div className="h-12 shrink-0 border-t border-line bg-panel px-4 flex items-center gap-5 text-[13px] text-muted font-mono select-none">
      <span className={cls("flex items-center gap-1", wsConnected ? "text-ok" : "text-danger")}>
        {wsConnected ? <Wifi size={16} /> : <WifiOff size={16} />}
        {wsConnected ? "live" : "offline"}
      </span>

      <Metric icon={<Cpu size={16} />} label="CPU" value={stats ? `${stats.cpu_percent.toFixed(0)}%` : "—"}
        pct={stats?.cpu_percent} />
      <Metric icon={<MemoryStick size={16} />} label="RAM"
        value={stats ? `${stats.ram_used_gb.toFixed(1)}/${stats.ram_total_gb.toFixed(0)}G` : "—"}
        pct={stats?.ram_percent} />

      {gpu ? (
        <>
          <span className="flex items-center gap-1 text-text/80" title={gpu.name}>
            <Zap size={16} className="text-accent" />
            {gpu.name.replace("NVIDIA GeForce ", "")}
          </span>
          <Metric icon={<Activity size={16} />} label="GPU" value={`${gpu.util_percent.toFixed(0)}%`}
            pct={gpu.util_percent} />
          <Metric label="VRAM"
            value={`${(gpu.vram_used_mb / 1024).toFixed(1)}/${(gpu.vram_total_mb / 1024).toFixed(0)}G`}
            pct={(gpu.vram_used_mb / Math.max(gpu.vram_total_mb, 1)) * 100} />
          {gpu.temperature_c != null && <span>{gpu.temperature_c.toFixed(0)}°C</span>}
        </>
      ) : (
        <span className="text-muted/60">no NVIDIA GPU</span>
      )}

      {stats?.disk && (
        <Metric icon={<HardDrive size={16} />} label="Disk"
          value={`${stats.disk.free_gb.toFixed(0)}G free`} pct={stats.disk.percent} />
      )}

      <span className="ml-auto flex items-center gap-2">
        {(stats?.headless_browsers ?? 0) > 0 && (
          <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-accent/10 text-accent border border-accent/30"
            title="An AI is checking a page/game in a headless browser — no window will appear; this pill is the indicator.">
            <Globe size={13} className="animate-pulse" />
            headless browser active
          </span>
        )}
        {running > 0 && <span className="text-brand">{running} job{running > 1 ? "s" : ""} running</span>}
        <button onClick={() => setShowStatusBar(false)} className="p-0.5 rounded hover:bg-panel2 hover:text-text" title="Hide the status bar"><ChevronDown size={15} /></button>
      </span>
    </div>
  );
}

function Metric({
  icon,
  label,
  value,
  pct,
}: {
  icon?: React.ReactNode;
  label: string;
  value: string;
  pct?: number | null;
}) {
  const color = pct == null ? "" : pct > 85 ? "text-danger" : pct > 60 ? "text-warn" : "text-text/80";
  return (
    <span className="flex items-center gap-1" title={`${label} ${value}`}>
      {icon}
      <span className="text-muted">{label}</span>
      <span className={color}>{value}</span>
      {pct != null && (
        <span className="w-14 h-2 rounded bg-panel2 overflow-hidden inline-block align-middle">
          <span className={cls("block h-full", pct > 85 ? "bg-danger" : pct > 60 ? "bg-warn" : "bg-brand-600")}
            style={{ width: `${Math.min(100, pct)}%` }} />
        </span>
      )}
    </span>
  );
}
