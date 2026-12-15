import { useEffect, useState } from "react";
import { ArrowRight, Brain, X } from "lucide-react";
import { api } from "../api/client";
import type { AgentInfo } from "../types";
import { agentLabel, orderedAgents } from "./ExplorerAgents";

const fields = {goal:"Current objective", architecture:"Architecture & key files", decisions:"Decisions & reasons",
  preferences:"Design preferences", issues:"Known issues & failed approaches", next:"Next steps & verification"};

export function MemoryPanel({path, agents, current, onClose, switchTo}:{
  path:string;agents:AgentInfo[];current:string;onClose:()=>void;switchTo:(id:string)=>void;
}) {
  const [data,setData] = useState<Awaited<ReturnType<typeof api.projectMemory>>>();
  const [notes,setNotes] = useState<Record<string,string>>({});
  const [target,setTarget] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [confirm,setConfirm] = useState(false);
  useEffect(()=>{
    let live=true;
    api.projectMemory(path).then(d=>{if(live){setData(d);setNotes(d.notes)}})
      .catch(e=>{if(live)setError(e.message)});
    return ()=>{live=false};
  },[path]);
  async function save(patch:{enabled?:boolean;clear?:boolean;notes?:Record<string,string>}) {
    setBusy(true);setError("");
    try {
      const d=await api.updateMemory({path,...patch});
      setData(d);if(patch.notes||patch.clear)setNotes(d.notes);
      setConfirm(false);
    } catch(e:any){setError(e.message)}
    finally {setBusy(false)}
  }
  const dirty=JSON.stringify(notes)!==JSON.stringify(data?.notes);
  return <div role="dialog" aria-label="Project memory" className="agent-config absolute bottom-12 left-2 z-50 bg-panel border border-line rounded-xl p-3 text-xs shadow-card overflow-y-auto">
    <header className="flex items-center gap-2"><Brain size={16} className="text-brand"/><strong>Shared project memory</strong>
      <button className="ml-auto" onClick={onClose} title="Close memory"><X size={15}/></button></header>
    <p className="truncate text-muted my-2" title={path}>{path}</p>
    {error && <p role="alert" className="text-danger break-words">{error}</p>}
    {!data&&!error && "Loading…"}
    {data && <>
      <label className="flex items-center gap-2"><input type="checkbox" checked={data.enabled&&data.globalEnabled}
        disabled={busy||!data.globalEnabled} onChange={e=>save({enabled:e.target.checked})}/> Share across agents in this project</label>
      <p className="text-muted text-[11px] mt-1">{!data.globalEnabled ? "Disabled in Settings → General." :
        "Switching agents includes these notes and recent structured activity with the next message. Leave credentials out."}</p>
      {data.globalEnabled && data.enabled && <>
        <div className="grid gap-2 mt-3">{Object.entries(fields).map(([field,label])=>
          <label key={field}>{label}<textarea className="input !text-xs !py-1 mt-1 resize-y" rows={2} maxLength={350}
            value={notes[field]||""} disabled={busy} onChange={e=>setNotes({...notes,[field]:e.target.value})}/></label>)}</div>
        <button className="btn-primary !text-xs mt-2" disabled={!dirty||busy} onClick={()=>save({notes})}>Save notes</button>
        <h4>Handoff preview {data.source && " · "+data.source}</h4>
        <div className="whitespace-pre-wrap break-words text-muted leading-5 max-h-40 overflow-auto">{data.preview||"No shared activity yet. Save a brief or start a new task."}</div>
        <div className="flex gap-2 mt-2">
          <select aria-label="Hand off to" className="input min-w-0" value={target} onChange={e=>setTarget(e.target.value)}>
            <option value="">Hand off to…</option>
            {orderedAgents(agents).filter(a=>a.available&&a.id!==current).map(a=><option key={a.id} value={a.id}>{agentLabel(a)}</option>)}
          </select>
          <button className="btn-primary !text-xs" disabled={!target||busy||dirty||!data.preview} onClick={()=>switchTo(target)}>Switch <ArrowRight size={13}/></button>
        </div>
        <p className="text-muted mt-1 text-[11px]">Switching alone sends nothing. Activity refreshes when you send.</p>
      </>}
      <button className="text-danger text-[11px] mt-3" disabled={busy} onClick={()=>confirm?save({clear:true}):setConfirm(true)}>
        {confirm?"Confirm clearing notes and activity":"Clear shared memory"}</button>
    </>}
  </div>;
}
