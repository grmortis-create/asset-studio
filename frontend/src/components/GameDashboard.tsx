import { useEffect, useState } from "react";
import { Activity, ArrowLeft, ArrowRight, Box, Check, ChevronRight, Film, FolderOpen, Headphones, ImageIcon, ListChecks, X } from "lucide-react";
import { api, type GameAsset } from "../api/client";
import type { WorkflowAgent, WorkflowDetail, WorkflowRun, WorkspaceRoot } from "../types";
import ModelViewer from "./ModelViewer";
import { cls } from "./ui";

const icons = {Models:Box,Art:ImageIcon,Audio:Headphones,Video:Film};
const departments = ["All","Game","Art","Audio","QA"];
const department = (a:WorkflowAgent) => {
  const hint = [a.label,a.phaseTitle,a.lastTool,a.promptPreview].join(" ");
  if (/\b(audio|sound|music|sfx|voice)\b/i.test(hint)) return "Audio";
  if (/\b(test|testing|tests|QA|verification|review|lint|build)\b/i.test(hint)) return "QA";
  return a.modeling || /\b(image|art|texture|model|blender|render|sprite|3d)\b/i.test(hint) ? "Art" : "Game";
};
const belongs=(r:WorkflowRun,id:string)=>r.project_id===id || r.project_id.endsWith("--"+id);
const colors:Record<string,string>={approved:"text-ok",pending:"text-warn",rejected:"text-danger"};
const title=(f:GameAsset)=>f.file.split("/").pop();
function Preview({f}:{f:GameAsset}) {
  const url=api.wsRaw(f.path)+"&v="+f.version;
  if(f.kind==="Audio")return <div className="flex flex-col items-center gap-6 max-w-full p-3"><Headphones size={48} className="text-accent"/><audio className="max-w-full" src={url} controls/></div>;
  if(f.kind==="Video")return <video className="w-full h-full" controls src={url}/>;
  if(f.kind==="Art")return <img className="w-full h-full object-contain" src={url} alt={f.file}/>;
  if(/\.(glb|obj|stl|ply)$/i.test(f.path))return <ModelViewer src={/\.glb$/i.test(f.path)?url:api.wsModel(f.path)+"&v="+f.version}/>;
  return <button className="btn" onClick={()=>api.wsOpen(f.path)}>Open {title(f)}</button>;
}

export function GameDashboard({selected,runs,open,onAgent}:{selected:WorkflowDetail|null;runs:WorkflowRun[];open:(r:WorkflowRun)=>void;onAgent:(a:WorkflowAgent)=>void}) {
  const [roots,setRoots]=useState<WorkspaceRoot[]>([]);
  const [scope,setScope]=useState("");
  useEffect(()=>{api.wsRoots().then(setRoots).catch(()=>setError("Could not load projects."))},[]);
  const root=roots.find(r=>scope===r.id) || roots.find(r=>selected && belongs(selected,r.id)) || roots[0];
  const [inventory,setInventory]=useState<Awaited<ReturnType<typeof api.gameAssets>> & {root:string}>();
  const [kind,setKind]=useState("All"), [status,setStatus]=useState("All"), [dept,setDept]=useState("All");
  const [filter,setFilter]=useState(""), [picked,pick]=useState(""), [error,setError]=useState("");
  const [refresh,update]=useState(0),[saving,setSaving]=useState(false);
  const [agentState,setAgentState]=useState("All");
  const path=root?.path;
  useEffect(()=>{
    if(!path)return;
    let live=true,timer=0;
    async function read(){
      if(!document.hidden)try{
        const data=await api.gameAssets(path!);
        if(live){setInventory({...data,root:path!});setError("")}
      }catch(e:any){if(live)setError(e.message)}
      if(live)timer=window.setTimeout(read,7000);
    }
    read();
    return ()=>{live=false;clearTimeout(timer)};
  },[path,refresh]);
  const data=inventory?.root===path?inventory:undefined;
  const assets=data?.assets||[];
  const accepted=assets.filter(f=>f.status==="approved");
  const pending=assets.filter(f=>f.status==="pending");
  const shown=assets.filter(f=>(kind==="All"||kind===f.kind)&&(status==="All"||status===f.status)&&f.file.toLowerCase().includes(filter.toLowerCase()));
  const index=Math.max(0,shown.findIndex(f=>f.file===picked)),file=shown[index];
  const list=root?runs.filter(r=>belongs(r,root.id)):[];
  const run=selected && root && belongs(selected,root.id)?selected:null;
  const agents=run?.agents||[];
  const visible=agents.filter(a=>(dept==="All"||department(a)===dept) && (agentState==="All"||a.state===agentState));
  const decide=async(patch:{manual?:boolean;file?:string;version?:string;decision?:string})=>{
    if(!path||saving)return;
    setSaving(true);
    try{await api.reviewAsset({...patch,path});update(n=>n+1)}
    catch(e:any){setError(e.message)}
    finally{setSaving(false)}
  };
  const manifest=()=>{
    const blob=new Blob([JSON.stringify({project:root.name,assets:accepted.map(({file,kind,version})=>({file,kind,version}))},null,2)],{type:"application/json"});
    const link=document.createElement("a");
    link.href=URL.createObjectURL(blob);link.download="approved-assets.json";link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  useEffect(()=>{if(selected){setScope("");pick("")}},[selected?.project_id]);
  const chip=(on:boolean)=>cls("shrink-0 rounded-md px-2 py-1.5",on?"bg-brand/15 text-brand":"text-muted hover:bg-panel2");
  return <div className="h-full overflow-auto bg-bg p-4 text-xs space-y-4">
    <header className="flex items-center flex-wrap gap-3">
      <div className="mr-auto"><div className="flex gap-2 items-center text-ok text-[10px] uppercase tracking-widest"><Activity size={13}/> Studio activity</div>
        <h2 className="font-semibold text-lg mt-1">Game dashboard</h2></div>
      <select aria-label="Game project" className="input !w-auto max-w-full !text-xs" value={root?.id||""} onChange={e=>{
        const id=e.target.value;setScope(id);pick("");const r=runs.find(x=>belongs(x,id));if(r)open(r);
      }}>{roots.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select>
      <label className="flex items-center gap-1.5 rounded-lg border border-line p-2" title="Manual review requires approval before an asset appears in the export. Original files stay in place.">
        <input type="checkbox" checked={!!data?.manual} disabled={!data||saving} onChange={e=>decide({manual:e.target.checked})}/> Manual review</label>
    </header>
    {error && <p className="text-danger">{error}</p>}
    <div className="grid gap-2 grid-cols-[repeat(auto-fit,minmax(110px,1fr))]">
      {[["Active agents",run?.running||0,"text-ok"],["Completed",run?.done||0,"text-brand"],["Issues",run?.error||0,"text-danger"],["Pending review",pending.length,"text-warn"],["Approved",accepted.length,"text-ok"]].map(([label,n,color])=>
        <div key={label} className="border border-line bg-panel rounded-xl p-3"><div className="text-muted">{label}</div><div className={cls("text-xl font-semibold tabular-nums mt-1",String(color))}>{n}</div></div>)}
    </div>
    <div className="grid gap-4 grid-cols-[repeat(auto-fit,minmax(min(100%,390px),1fr))]">
      <section className="rounded-xl border border-line bg-panel overflow-hidden min-w-0">
        <div className="p-3 space-y-3">
          <div className="flex gap-2 items-center font-semibold text-sm"><ListChecks size={16} className="text-ok"/> Assignments
            <select className="ml-auto bg-panel2 rounded text-xs p-1 font-normal" aria-label="Assignment status" value={agentState} onChange={e=>setAgentState(e.target.value)}>
              {["All","running","done","error"].map(s=><option key={s}>{s}</option>)}</select>
          </div>
          <select className="input !text-xs" aria-label="Workflow session" value={run?.runId||""} onChange={e=>{const r=list.find(r=>r.runId===e.target.value);if(r)open(r)}}>
            {!run&&<option value="">Select a workflow</option>}{list.map(r=><option key={r.runId} value={r.runId}>{r.name} · {r.task.slice(0,70)}</option>)}
          </select>
          <div className="flex gap-1 flex-wrap">{departments.map(d=><button key={d} className={chip(dept===d)} onClick={()=>setDept(d)}>{d}</button>)}</div>
        </div>
        <div className="max-h-[55vh] overflow-auto">
          {!visible.length&&<p className="p-4 text-muted">No matching assignments in this session.</p>}
          {departments.slice(1).map(d=>{
            const rows=visible.filter(a=>department(a)===d);
            return rows.length>0&&<div key={d}>
              <div className="bg-panel2 px-4 py-2 text-muted font-semibold">{d} · {rows.length}</div>
              {rows.map(a=><button key={a.agentId} onClick={()=>onAgent(a)} className="w-full p-3 text-left border-t border-line hover:bg-panel2">
                <div className="flex items-center gap-2"><span className={cls("rounded-full h-2 w-2 shrink-0",a.state==="running"?"bg-ok animate-pulse":a.state==="error"?"bg-danger":"bg-muted")}/>
                  <b className="truncate">{a.label}</b><span className="ml-auto text-muted truncate">{a.model}</span><span>{a.state}</span><ChevronRight size={13}/></div>
                <p className="text-muted mt-1.5 line-clamp-2 break-words">{a.lastTool} {a.lastToolSummary||a.resultPreview||a.promptPreview}</p>
              </button>)}
            </div>
          })}
        </div>
      </section>
      <section className="rounded-xl border border-line bg-panel min-w-0 p-3 space-y-3">
        <div className="flex items-center gap-2"><b className="text-sm">Asset review</b><span className="text-muted">{shown.length}</span>
          <button disabled={!accepted.length} onClick={manifest} className="ml-auto text-brand disabled:opacity-40">Export approved list</button></div>
        <div className="flex gap-1 flex-wrap">
          <button className={chip(kind==="All")} onClick={()=>setKind("All")}>All</button>
          {Object.entries(icons).map(([k,Icon])=><button key={k} className={cls(chip(k===kind),"flex gap-1 items-center")} onClick={()=>setKind(k)}><Icon size={13}/>{k}</button>)}
        </div>
        <div className="flex gap-2"><input className="input !text-xs !py-1 min-w-0" placeholder="Filter files or folders" value={filter} onChange={e=>setFilter(e.target.value)}/>
          <select aria-label="Review status" className="bg-panel2 rounded-md p-1" value={status} onChange={e=>setStatus(e.target.value)}>
            {["All","pending","approved","rejected"].map(v=><option key={v}>{v}</option>)}</select></div>
        <div className="h-[clamp(210px,32vh,480px)] rounded-lg bg-bg flex items-center justify-center overflow-hidden">
          {file?<Preview key={file.path+file.version} f={file}/>:<span className="text-muted">{data?"No matching assets":"Loading assets…"}</span>}
        </div>
        {file&&<>
          <div className="flex gap-2 items-center">
            <button title="Previous" onClick={()=>pick(shown[(index+shown.length-1)%shown.length].file)}><ArrowLeft size={15}/></button>
            <b className="truncate" title={file.file}>{title(file)}</b><span className={cls("ml-auto",colors[file.status])}>{file.status}</span>
            <button title="Reveal file" onClick={()=>api.wsReveal(file.path)}><FolderOpen size={15}/></button>
            <button title="Next" onClick={()=>pick(shown[(index+1)%shown.length].file)}><ArrowRight size={15}/></button>
          </div>
          <div className="flex items-center gap-2">
            <button disabled={saving||file.status==="approved"} className="btn !text-xs text-ok" onClick={()=>decide({file:file.file,version:file.version,decision:"approved"})}><Check size={14}/> Approve</button>
            <button disabled={saving||file.status==="rejected"} className="btn !text-xs text-danger" onClick={()=>decide({file:file.file,version:file.version,decision:"rejected"})}><X size={14}/> Reject</button>
            <button className="ml-auto text-brand" onClick={()=>pick("")}>Latest</button>
          </div>
        </>}
        <p className="text-[11px] text-muted">{data?.manual?"New prompts ask agents to stage assets in studio-review/ and wait for approval.":"Auto-accept · No dashboard instructions sent to agents."} Decisions filter the exported list and leave originals in place.</p>
        {data?.partial&&<p className="text-warn">Large project · showing a partial inventory</p>}
        <div className="max-h-48 overflow-auto">{shown.slice(0,300).map(f=>{
          const Icon=icons[f.kind as keyof typeof icons]||Box;
          return <button key={f.path} className={cls("w-full flex items-center gap-2 p-1.5 rounded hover:bg-panel2",f===file&&"bg-brand/10")} onClick={()=>pick(f.file)}>
            {f.kind==="Art"?<img loading="lazy" className="w-10 h-8 object-cover rounded" alt="" src={api.wsRaw(f.path)+"&w=128&v="+f.version}/>:<Icon size={17} className="mx-3 text-muted"/>}
            <span className="truncate" title={f.file}>{f.file}</span><span className={cls("ml-auto",colors[f.status])}>{f.status}</span>
          </button>
        })}</div>
        {shown.length>300&&<p className="text-muted">Showing the latest 300. Filter by folder or file name for older assets.</p>}
      </section>
    </div>
  </div>;
}
