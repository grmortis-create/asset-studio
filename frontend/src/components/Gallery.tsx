import { useEffect, useState } from "react";
import { ArrowDownToLine, ChevronLeft, ChevronRight, Heart, Images, RefreshCw, Search, X } from "lucide-react";
import { api } from "../api/client";
import { cls } from "./ui";

type Shot = {id:string; project:string; name:string; time:number};
type Group = {id:string; name:string; color:string};
const norm = (p:string) => p.replace(/\\/g,"/").toLowerCase().replace(/\/$/,"");
const projectName = (p:string) => p.split(/[\\/]/).pop() || "Unassigned";
const src = (s:Shot) => "/api/workspace/generated/"+s.id;

export function useGallery() {
  const [images,setImages] = useState<Shot[]>([]);
  const [error,setError] = useState(false);
  const [refresh,setRefresh] = useState(0);
  useEffect(()=>{
    let alive = true;
    const load = async () => {
      if(document.hidden) return;
      try {
        const rows = await api.generatedImages();
        if(alive) {setImages(rows);setError(false);}
      } catch { if(alive) setError(true); }
    };
    load();
    const timer = window.setInterval(load,20000);
    document.addEventListener("visibilitychange",load);
    return ()=>{alive=false;clearInterval(timer);document.removeEventListener("visibilitychange",load)};
  },[refresh]);
  const counts = new Map<string,number>();
  for(const s of images) counts.set(norm(s.project),(counts.get(norm(s.project))||0)+1);
  return {images,error,refresh:()=>setRefresh(v=>v+1),count:(p:string)=>counts.get(norm(p))||0};
}

export function Gallery({gallery,initial,groupOf}:{gallery:ReturnType<typeof useGallery>;initial:string;groupOf:(path:string)=>Group|undefined}) {
  const [project,setProject] = useState(initial);
  const [category,setCategory] = useState("");
  const [query,setQuery] = useState("");
  const [favorites,setFavorites] = useState<string[]>(()=>{
    try{return JSON.parse(localStorage.getItem("gallery-favorites")||"[]")}catch{return []}
  });
  const [liked,setLiked] = useState(false);
  const [selected,setSelected] = useState("");
  const groups = new Map<string,Group>();
  const projects = new Map<string,string>();
  for(const item of gallery.images){
    const g=groupOf(item.project);
    if(g) groups.set(g.id,g);
    projects.set(norm(item.project)||"?",projectName(item.project));
  }
  const rows=gallery.images.filter(item=>{
    const g=groupOf(item.project);
    return (!project || (norm(item.project)||"?")===norm(project)) && (!category || (g?.id||"?")===category)
      && (!liked || favorites.includes(item.id)) && [item.name,projectName(item.project),g?.name||""].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  });
  const index=rows.findIndex(s=>s.id===selected);
  const current=rows[index];
  const move=(d:number)=>setSelected(rows[(index+d+rows.length)%rows.length].id);
  function heart(s:Shot) {
    const on=favorites.includes(s.id);
    return <button aria-pressed={on} title={on?"Remove favorite":"Save favorite"} onClick={()=> {
      const next=on?favorites.filter(id=>id!==s.id):[...favorites,s.id];
      setFavorites(next);localStorage.setItem("gallery-favorites",JSON.stringify(next));
    }} className="p-1.5 rounded-full bg-black/60 text-white hover:bg-black/80"><Heart size={14} className={on?"fill-danger text-danger":""}/></button>;
  }
  if(current) return <div className="h-full min-h-0 flex flex-col bg-panel text-xs" onKeyDown={e=>{
    if(e.key==="Escape")setSelected("");
    if(e.key==="ArrowLeft")move(-1);
    if(e.key==="ArrowRight")move(1);
  }}>
    <div className="flex items-center p-2 gap-2">
      <button autoFocus title="Back to gallery" className="p-1" onClick={()=>setSelected("")}><X size={16}/></button>
      <span className="flex-1 truncate">{projectName(current.project)}</span>
      <a href={src(current)} download={current.name} title="Download original"><ArrowDownToLine size={16}/></a>
      {heart(current)}
    </div>
    <div className="flex-1 min-h-0">
      <img className="w-full h-full object-contain" src={src(current)} alt={current.name}/>
    </div>
    <div className="flex items-center justify-center gap-3 p-2 tabular-nums">
      <button title="Previous image" className="btn" onClick={()=>move(-1)}><ChevronLeft size={14}/></button>
      {index+1} / {rows.length}
      <button title="Next image" className="btn" onClick={()=>move(1)}><ChevronRight size={14}/></button>
    </div>
  </div>;
  return <section className="h-full flex flex-col text-xs bg-panel" aria-label="Generated images">
    <div className="p-3 space-y-3 border-b border-line">
      <div className="flex items-center gap-2"><Images size={17} className="text-brand"/><strong className="text-sm">Image gallery</strong>
        <span className="text-muted">{rows.length}</span>
        <button className="ml-auto p-1" title="Favorites" aria-pressed={liked} onClick={()=>setLiked(!liked)}><Heart size={16} className={liked?"fill-danger text-danger":"text-muted"}/></button>
        <button title="Refresh gallery" onClick={gallery.refresh} className="p-1"><RefreshCw size={14}/></button>
      </div>
      <div className="flex flex-wrap gap-2">
        <select aria-label="Gallery project" value={norm(project)} onChange={e=>{setSelected("");setProject(e.target.value);setCategory("")}} className="input !text-xs !py-1.5 min-w-0 flex-1">
          <option value="">All projects</option>
          {[...projects].sort((a,b)=>a[1].localeCompare(b[1])).map(([p,n])=><option key={p} value={p} title={p}>{n} ({gallery.count(p==="?"?"":p)})</option>)}
        </select>
        <label className="flex items-center gap-1 border border-line rounded-lg bg-panel2 px-2 min-w-0 flex-1"><Search size={14} className="text-muted"/><input value={query} onChange={e=>setQuery(e.target.value)} placeholder="Search images" className="bg-transparent outline-none min-w-0 w-full"/></label>
      </div>
      <div className="flex gap-1.5 overflow-x-auto pb-1">
        {[{id:"",name:"All images",color:""},...groups.values(),{id:"?",name:"Uncategorized",color:"#8991a1"}].map(g=>
          <button key={g.id} onClick={()=>{setCategory(g.id);setProject("");setSelected("");if(!g.id){setLiked(false);setQuery("")}}}
            className={cls("shrink-0 flex items-center gap-1.5 rounded-full px-2.5 py-1",category===g.id&&!project?"bg-brand/15 text-brand":"bg-panel2 text-muted hover:text-text")}>
            {g.color && <span className="h-2 w-2 rounded-full" style={{background:g.color}}/>}{g.name}
          </button>)}
      </div>
    </div>
    <div className="overflow-auto p-3 flex-1">
      {gallery.error && <div className="text-warn mb-2">Gallery unavailable. Check that the updated backend is running.</div>}
      {!rows.length && !gallery.error && <div className="text-center text-muted py-8">No matching images</div>}
      <div className="grid gap-3" style={{gridTemplateColumns:"repeat(auto-fill,minmax(min(158px,100%),1fr))"}}>
        {rows.map(s=><article className="relative group" key={s.id}>
          <button className="w-full text-left" title={s.name} onClick={()=>setSelected(s.id)}>
            <img loading="lazy" decoding="async" className="w-full aspect-[4/3] rounded-lg object-cover bg-panel2 border border-line group-hover:border-brand" alt={s.name} src={src(s)+"?thumbnail=true"}/>
            <span className="mt-1.5 flex gap-1.5 items-center">
              <span className="w-2 h-2 rounded-full shrink-0" style={{background:groupOf(s.project)?.color||"#8991a1"}}/>
              <span className="truncate">{projectName(s.project)}</span>
              <span className="ml-auto text-[10px] text-muted shrink-0">{new Date(s.time*1000).toLocaleDateString(undefined,{month:"short",day:"numeric"})}</span>
            </span>
          </button>
          <div className={cls("absolute top-2 right-2",!favorites.includes(s.id)&&"opacity-0 group-hover:opacity-100 focus-within:opacity-100")}>{heart(s)}</div>
        </article>)}
      </div>
    </div>
  </section>;
}
