import { createPortal } from "react-dom";
import { Check, RefreshCw, X, Plus } from "lucide-react";
import { refreshCodex } from "./CodexPanel";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { AgentMark, agentColor } from "./ExplorerAgents";
import { useStore } from "../store/useStore";
import { api } from "../api/client";
import type { UsageSummary } from "../types";
import { JobProgress } from "./TopJobProgress";
import { cls, pollWhileVisible } from "./ui";

const fmtDur = (s: number) => {
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
};
const shortLabel = (key: string) =>
  key === "session" ? "Session (5h)" : key === "weekly" ? "Weekly (7d)"
    : key === "weekly_opus" ? "Opus (7d)" : key === "weekly_sonnet" ? "Sonnet (7d)" : key;
const tinyLabel = (key: string) =>
  key === "session" ? "5h" : key === "weekly" ? "wk" : shortLabel(key);

/** One meter, whichever list it came from. */
interface Row { key: string; label: string; short: string; percent: number; reset_seconds: number }

/** Every limit this account has, in one list.
 *
 *  `windows` carries the shared buckets — the 5h session and the weekly total. The PER-MODEL
 *  ones are only in `limits`, and a Fable allowance is exactly that: a separate weekly pot,
 *  half the plan's usage on some accounts, which the bar never showed at all.
 *
 *  It used to be readable only from a pill in the far top-right corner, and that pill did not
 *  show Fable either — it took whichever bucket was FULLEST, so with the session at 9% and
 *  Fable at 0% it read "5h 9%". A meter named after one thing and showing another is worse than
 *  no meter. The scoped buckets are drawn here instead, beside the two they belong with.
 *
 *  A scoped bucket is kept even at 0%: an untouched allowance is a fact worth seeing, and
 *  hiding it is how it became invisible in the first place. */
function rowsOf(usage: UsageSummary | null): Row[] {
  const wins = (usage?.windows || []).filter((w) => w.key === "session" || w.key === "weekly" || w.percent > 0);
  const out: Row[] = wins.map((w) => ({
    key: w.key, label: shortLabel(w.key), short: tinyLabel(w.key),
    percent: w.percent, reset_seconds: w.resets_at
      ? Math.max(0, (Date.parse(w.resets_at) - Date.now()) / 1000)
      : w.reset_seconds,
  }));
  const seen = new Set(out.map((r) => r.label.toLowerCase()));
  for (const l of usage?.limits || []) {
    if (!l.model) continue;                       // shared buckets are already above
    const label = `${l.model} (7d)`;
    if (seen.has(label.toLowerCase())) continue;  // the window list already had this model
    seen.add(label.toLowerCase());
    // `windows` gets its countdown from the backend; a scoped bucket carries only the timestamp.
    const secs = l.resets_at ? Math.max(0, (new Date(l.resets_at).getTime() - Date.now()) / 1000) : 0;
    out.push({ key: `scoped:${l.model}`, label, short: l.model.toLowerCase(),
               percent: l.percent, reset_seconds: secs });
  }
  return out;
}

const providers = ["claude","codex","river"] as const;
type Provider = typeof providers[number];
const names = {claude:"Claude",codex:"Codex",river:"River AI"};
type Prefs = {place:"top"|"bottom"; style:"bars"|"rings"; pins:Provider[]; session:number; weekly:number};
const initial:Prefs = {place:"top",style:"bars",pins:[],session:0,weekly:0};
const key = "studio-plan-display";
function readPrefs():Prefs {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "{}");
    return {...initial,...value,pins:providers.filter(id=>value.pins?.includes(id))};
  } catch {return initial;}
}
export const usePlan = create<{prefs:Prefs; agent:string; folder:string; engine:string; change:(patch:Partial<Prefs>)=>void}>((set,get)=>({
  prefs:readPrefs(),agent:"claude",folder:"",engine:"claude",
  change(patch) {
    const prefs={...get().prefs,...patch};
    localStorage.setItem(key,JSON.stringify(prefs));
    set({prefs});
  }
}));
window.addEventListener("storage",e=>{if(e.key===key)usePlan.setState({prefs:readPrefs()});});

export function PlanControls(){
  const {prefs:p,change}=usePlan();
  const button=(active:boolean)=>cls("flex-1 rounded border py-1",active?"border-brand/60 bg-brand/10 text-brand":"border-line hover:bg-panel2");
  return <section className="space-y-2 border-b border-line px-1 pb-2 mb-2">
    <div className="text-[10px] uppercase tracking-wide text-muted">Plan usage</div>
    <div className="flex gap-1">
      <button className={button(p.place==="top")} onClick={()=>change({place:"top"})}>Top</button>
      <button className={button(p.place==="bottom")} onClick={()=>change({place:"bottom"})}>Bottom</button>
    </div>
    <div className="flex gap-1">
      <button className={button(p.style==="bars")} onClick={()=>change({style:"bars"})}>Bars</button>
      <button className={button(p.style==="rings")} onClick={()=>change({style:"rings"})}>Rings</button>
    </div>
    <div className="flex items-center justify-between">
      <button className={cls("rounded px-2 py-1",!p.pins.length?"bg-brand/10 text-brand":"hover:bg-panel2")} onClick={()=>change({pins:[]})}>Follow agent</button>
      {providers.map(id=>{
        const on=p.pins.includes(id);
        return <button key={id} title={"Pin "+names[id]+" usage"} aria-pressed={on}
          className={cls("p-1.5 rounded border",on?"border-brand/60 bg-brand/10":"border-transparent hover:bg-panel2 opacity-70")}
          onClick={()=>change({pins:on?p.pins.filter(x=>x!==id):[...p.pins,id]})}><AgentMark id={id} size={16}/></button>;
      })}
    </div>
    <div className="text-[10px] text-muted">Select multiple icons to keep their usage visible.</div>
    {(p.pins.includes("river")||!p.pins.length)&&<details>
      <summary className="cursor-pointer text-muted">River AI token targets</summary>
      <p className="text-[10px] my-1">Personal goals for recorded output across workspaces. Leave blank for token counts.</p>
      {(["session","weekly"] as const).map(k=><label key={k} className="flex items-center gap-2 my-1">
        {tinyLabel(k)}<input type="number" min="1" placeholder="Optional" className="input !py-1 min-w-0" value={p[k]||""}
          onChange={e=>change({[k]:Math.max(0,Math.floor(Number(e.target.value)))})}/></label>)}
    </details>}
  </section>;
}

function Reading({id,label,value,time,detail}:{id:Provider;label:string;value?:number;time?:string;detail:string}){
  const rings=usePlan(s=>s.prefs.style==="rings");
  const tight=usePlan(s=>s.prefs.pins.length>1) && id!=="river";
  const pct=Math.min(100,Math.max(0,value??0));
  const color=pct>=95?"#f87171":pct>=80?"#eab358":agentColor(id);
  return <span className="inline-flex items-center gap-1 tabular-nums" title={detail} aria-label={detail}>
    {value!=null && (rings ? <span className="relative grid place-items-center w-6 h-6">
      <svg viewBox="0 0 28 28" className="absolute inset-0 -rotate-90" aria-hidden="true">
        <circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" opacity=".2" strokeWidth="3"/>
        <circle cx="14" cy="14" r="12" fill="none" stroke={color} strokeWidth="3" pathLength="100" strokeDasharray={pct+" 100"}/>
      </svg><b className="text-[9px] text-text">{Math.round(value)>999?"999+":Math.round(value)}</b>
    </span> : <><span className="h-[5px] w-6 xl:w-8 rounded-full overflow-hidden bg-white/10">
      <span className="block h-full rounded-full transition-all" style={{width:pct+"%",backgroundColor:color}}/>
    </span><b className="text-text">{Math.round(value)}%</b></>)}
    {value==null && <b className="text-text">{label}</b>}
    {time&&<span className={cls("text-muted",tight&&"hidden xl:inline")}>{time}</span>}
  </span>;
}

function ProviderUsage({id,compact}:{id:Provider;compact:boolean}){
  const {prefs}=usePlan();
  const [usage,setUsage]=useState<UsageSummary|null>(null);
  const [anchor,setAnchor]=useState<DOMRect>();
  const [revision,reload]=useState(0);
  const [updated,setUpdated]=useState(0);
  const [counts,setCounts]=useState<{session:number;weekly:number}|null>(null);
  const [error,setError]=useState("");
  useEffect(()=>{
    let live=true;
    const stop=pollWhileVisible(async()=>{
      try{
        if(id==="river"){
          const r=await api.riverUsage();
          if(live)setCounts(r);
        }else{
          const r=await (id==="codex"?api.codexUsage():api.missionUsage());
          if(live)setUsage(r);
        }
        if(live){setError("");setUpdated(Date.now());}
      }catch{if(live)setError(id==="river"?"River usage unavailable. Restart the backend after updating Studio.":"Usage unavailable. Retrying shortly.");}
    },60000);
    return ()=>{live=false;stop();};
  },[id,revision]);
  const rows=rowsOf(usage);
  const common=rows.filter(w=>w.key==="session"||w.key==="weekly");
  const shown=compact&&common.length?common:rows;
  const title=[names[id],usage?.plan,usage?.stale?"Cached":null,error||usage?.error,
    ...rows.map(w=>w.label+" "+w.percent+"% used"+(w.reset_seconds>0?" · resets in "+fmtDur(w.reset_seconds):""))].filter(Boolean).join("\n");
  return <><button type="button" aria-expanded={!!anchor} aria-label={names[id]+" usage"}
    onClick={e=>setAnchor(e.currentTarget.getBoundingClientRect())}
    className="inline-flex shrink-0 items-center gap-1.5 hover:bg-panel2 rounded-md px-1 py-0.5" title={title} data-plan-provider={id}>
    <AgentMark id={id} size={15}/>
    {id==="river" && counts ? (["session","weekly"] as const).map(k=>{
      const n=counts[k], target=prefs[k], window=k==="session"?"5h":"7d";
      return <Reading key={k} id={id} label={Intl.NumberFormat("en",{notation:"compact",maximumFractionDigits:1}).format(n)+" tok"}
        value={target?n*100/target:undefined} time={window}
        detail={"River AI · "+n.toLocaleString()+" recorded output tokens in "+window+" across Studio workspaces"+(target?" · personal target "+target:"")+" · excludes short or unrecorded turns"}/>;
    }) : usage?.available && shown.length ? shown.map(w=><Reading key={w.key} id={id} label={w.short} value={w.percent}
      time={w.reset_seconds>0?(compact?"":w.short+" \u00b7 ")+fmtDur(w.reset_seconds):w.short}
      detail={names[id]+" · "+w.label+" · "+w.percent+"% used"+(w.reset_seconds>0?" · resets in "+fmtDur(w.reset_seconds):"")}/>) :
      <span title={error||usage?.error||title}>{error||usage?"—":"…"}</span>}
    {(usage?.stale||error)&&<span className="text-warn" title={title}>!</span>}
  </button>
  {anchor&&<UsageCard {...{id,anchor,usage,counts,updated,error}} close={()=>setAnchor(undefined)}
    refresh={(clear=false)=>{if(clear){setUsage(null);setUpdated(0);}reload(n=>n+1);}}/>}
  </>;
}

export function UsageLimitsBar({provider,folder,engine}:{provider:string;folder:string;engine:string}){
  const place=usePlan(s=>s.prefs.place);
  const visible=useStore(s=>s.showStatusBar);
  useEffect(()=>{
    usePlan.setState({agent:provider,folder,engine});
    return ()=>usePlan.setState({agent:"claude",folder:"",engine:"claude"});
  },[provider,folder,engine]);
  if(visible && folder && place==="bottom")return null;
  return <div className="flex items-center gap-3 px-3 py-1 bg-panel border-b border-line min-h-8">
    <PlanStrip/><JobProgress showIdle className="ml-auto shrink-0"/>
  </div>;
}

export function PlanStrip({bottom=false}:{bottom?:boolean}){
  const {prefs,agent}=usePlan();
  const ids=prefs.pins.length?providers.filter(id=>prefs.pins.includes(id)):providers.filter(id=>agent===id);
  if(!ids.length)return null;
  return <div className="flex items-center gap-3 min-w-0 overflow-x-auto whitespace-nowrap text-[11px] font-sans [scrollbar-width:none]">
    {ids.map(id=><ProviderUsage key={id} id={id} compact={bottom||ids.length>1}/>)}
  </div>;
}
type AccountList = Awaited<ReturnType<typeof api.codexAccounts>>;
const lastLimits = new Map<string,{rows:Row[];at:number;plan?:string}>();

function UsageCard({id,anchor,usage,counts,updated,error,close,refresh}:{
  id:Provider;anchor:DOMRect;usage:UsageSummary|null;counts:{session:number;weekly:number}|null;
  updated:number;error:string;close:()=>void;refresh:(clear?:boolean)=>void;
}){
  const [list,setList]=useState<AccountList>();
  const [email,setEmail]=useState("");
  const [pending,setPending]=useState(false);
  const [waiting,setWaiting]=useState(false);
  const [message,setMessage]=useState("");
  const [tick,setTick]=useState(0);
  const [now,setNow]=useState(Date.now);
  const prefs=usePlan(s=>s.prefs);
  const codex=id==="codex";
  const active=list?.accounts?.find(a=>a.active);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape")close();};
    window.addEventListener("keydown",key);
    const timer=setInterval(()=>setNow(Date.now()),10000);
    return ()=>{window.removeEventListener("keydown",key);clearInterval(timer);};
  },[close]);
  useEffect(()=>{
    if(!codex)return;
    let live=true;
    api.codexAccounts().then(r=>{if(live)setList(r);}).catch(()=>{
      if(live)setList({ok:false,error:"Saved accounts unavailable. Refresh the Studio backend and worker."});
    });
    api.codexStatus().then(r=>{if(live)setEmail(r.email);}).catch(()=>{});
    return ()=>{live=false;};
  },[codex,tick]);
  useEffect(()=>{
    if(!codex||!waiting)return;
    let live=true;
    const stop=pollWhileVisible(async()=>{
      const r=await api.codexStatus(true).catch(()=>null);
      if(!live||!r||r.login?.pending)return;
      if(r.login?.success||r.login?.error){
        setWaiting(false);setMessage(r.login?.error||"");
        setList(undefined);setTick(n=>n+1);refresh(true);void refreshCodex(true);
      }
    },2500);
    return ()=>{live=false;stop();};
  },[codex,waiting]);
  useEffect(()=>{
    if(active && usage?.available && !usage.stale && updated)
      lastLimits.set(active.id,{rows:rowsOf(usage),at:updated,plan:usage.plan});
  },[active,updated,usage]);

  async function change(account?:string){
    setPending(true);setMessage("");
    try{
      if(account){
        const result=await api.codexAccounts(account);
        if(!result.ok)throw Error(result.error||"Switch failed");
        setList(result);setEmail("");refresh(true);void refreshCodex(true);
      }else if(codex){
        const r=await api.codexLogin("chatgpt");
        if(!r.ok)throw Error(r.error||"Sign-in failed");
        if(!r.opened && r.login?.auth_url)window.open(r.login.auth_url,"_blank","noopener,noreferrer");
        setWaiting(true);setMessage("Complete sign-in in your browser.");
      }else if(waiting){
        const r=await api.claudeRecheck();
        if(!r.logged_in)throw Error(r.reason||"Complete sign-in first.");
        setWaiting(false);refresh(true);
      }else{
        const r=await api.claudeLogin();
        if(!r.ok)throw Error(r.error||"Unable to start sign-in.");
        setWaiting(true);setMessage("Finish Claude login, then check the account.");
      }
    }catch(e){setMessage(String(e));}
    finally{setPending(false);}
  }
  const up=anchor.top>innerHeight/2;
  const width=Math.min(388,innerWidth-24);
  const rows=rowsOf(usage);
  const disabled=pending||!!list?.busy||codex&&waiting;
  const age=Math.max(0,Math.floor((now-updated)/60000));
  const style={width,left:Math.max(12,Math.min(innerWidth-width-12,anchor.right-width)),
    maxHeight:(up?anchor.top:innerHeight-anchor.bottom)-20,
    ...(up?{bottom:innerHeight-anchor.top+8}:{top:anchor.bottom+8})};
  return createPortal(<div className="fixed inset-0 z-[180]" onMouseDown={e=>{if(e.target===e.currentTarget)close();}}>
    <div role="dialog" aria-label={names[id]+" account usage"} style={style}
      className="fixed overflow-y-auto rounded-xl border border-line bg-panel p-3 text-xs text-text shadow-2xl font-sans">
      <div className="flex items-center gap-2 mb-3"><AgentMark id={id}/><b>{names[id]}</b>
        <span className="ml-auto text-[11px] text-muted">{usage?.stale?"Cached":!updated?"":age?"Checked "+age+"m ago":"Checked just now"}</span>
        <button title="Refresh usage" onClick={()=>{refresh();setTick(n=>n+1);}}><RefreshCw size={13}/></button>
        <button title="Close usage" onClick={close}><X size={14}/></button>
      </div>
      <div className="rounded-lg border border-line bg-panel2/50 p-3 space-y-3">
        <div className="flex items-center gap-2"><strong className="truncate">{active?.name||email||names[id]}</strong>
          {usage?.plan&&<span className="chip ml-auto">{usage.plan}</span>}</div>
        {rows.map(r=><div key={r.key}>
          <div className="font-medium">{r.label}</div>
          <div className="h-1.5 bg-line rounded-full my-1.5 overflow-hidden"><div className="h-full rounded-full"
            style={{width:Math.min(100,r.percent)+"%",background:r.percent>=95?"#f87171":r.percent>=80?"#eab358":agentColor(id)}}/></div>
          <div className="flex justify-between text-muted tabular-nums"><span>{r.percent}% used</span>
            {r.reset_seconds>0&&<span>Resets in {fmtDur(r.reset_seconds)}</span>}</div>
        </div>)}
        {counts&&(["session","weekly"] as const).map(k=><div key={k} className="flex justify-between">
          {shortLabel(k)}<span>{counts[k].toLocaleString()}{prefs[k]?" / "+prefs[k].toLocaleString():""} tokens</span></div>)}
        {id==="river"&&<p className="text-muted">Recorded Studio output across workspaces. Short or unrecorded turns are excluded.</p>}
        {(error||usage?.error)&&<p className="text-warn">{error||usage?.error}</p>}
      </div>
      {codex&&<div className="mt-3 space-y-1">
        <div className="text-muted text-[11px] font-medium px-1">Codex accounts</div>
        {list?.accounts?.map(a=>{
          const known=lastLimits.get(a.id);
          const meters=a.active?rows:known?.rows;
          return <button key={a.id} disabled={a.active||disabled} onClick={()=>change(a.id)}
            className={cls("flex items-center text-left gap-2 w-full rounded-md p-2 enabled:hover:bg-panel2",a.active&&"bg-panel2/50")}>
            <span className="w-3">{a.active&&<Check size={13} className="text-ok"/>}</span>
            <span className="flex-1 min-w-0"><span className="block truncate font-medium">{a.name}</span>
              <span className="block text-muted truncate">{[a.workspace,a.active?usage?.plan:known?.plan].filter(Boolean).join(" · ")}</span></span>
            <span className="text-[10px] text-muted text-right">
              {!a.active&&known&&<span>Last known · {new Date(known.at).toLocaleTimeString()}</span>}
              {meters?.slice(0,2).map(m=><span key={m.key} className="flex gap-2 items-center justify-end">
                <span className="w-12 bg-line h-1 rounded-full overflow-hidden"><span className="block h-full bg-brand" style={{width:m.percent+"%"}}/></span>
                {m.percent}% {m.short}</span>)}
              {!a.active&&!known&&"Switch"}
            </span>
          </button>;
        })}
        <p className="px-1 text-[11px] text-muted">{list?.busy?"Wait for active Codex work to finish before switching.":list?.error||"Switching applies to Codex across all workspaces."}</p>
      </div>}
      {message&&<p className="text-warn my-2 break-words">{message}</p>}
      <div className="mt-3 border-t border-line pt-2">
        {id==="river"?<button className="hover:text-brand" onClick={()=>{localStorage.setItem("settings-pane","models");useStore.getState().setTab("settings");close();}}>Manage River AI key in Settings</button>:
          <button disabled={disabled} onClick={()=>change()} className="flex gap-1 items-center hover:text-brand disabled:opacity-50">
            <Plus size={14}/>{codex?"Sign in with another account":waiting?"Check Claude sign-in":"Switch Claude account"}</button>}
      </div>
    </div>
  </div>,document.body);
}
