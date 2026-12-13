import { useState } from "react";
import { createPortal } from "react-dom";
import { Plug, Trash2, X } from "lucide-react";

type Entry = {name:string; enabled:boolean; type:string};
type Bridge = {connectors?:(action:string,value?:string)=>Promise<Entry[]>};
const example = JSON.stringify({mcpServers:{example:{command:"npx",args:["-y","your-mcp-package"]}}},null,2);

export function ConnectorButton(){
  const bridge = (window as Window & {studioBridge?:Bridge}).studioBridge;
  const [open,setOpen]=useState(false);
  const [entries,setEntries]=useState<Entry[]>([]);
  const [draft,setDraft]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function change(action:string,value?:string){
    if (!bridge?.connectors || busy) return;
    setBusy(true);setError("");
    try {
      const result=await bridge.connectors(action,value);
      setEntries(result);
      if(action==="install")setDraft("");
    } catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <>
    <button className="p-2 rounded text-muted hover:text-text" title="MCP connectors" onClick={()=>{setOpen(true);change("list");}}><Plug size={20}/></button>
    {open && createPortal(<div className="fixed inset-0 z-[150] grid place-items-center bg-black/60" onMouseDown={e=>{if(e.target===e.currentTarget)setOpen(false);}}>
      <div role="dialog" aria-label="MCP connectors" className="card w-[480px] max-w-[94vw] max-h-[90vh] overflow-auto p-5 space-y-4 text-sm" onKeyDown={e=>{if(e.key==="Escape")setOpen(false);}}>
        <div className="flex items-center gap-2 font-semibold"><Plug size={17} className="text-brand"/> MCP connectors
          <button title="Close" className="ml-auto" onClick={()=>setOpen(false)}><X size={16}/></button></div>
        {!bridge?.connectors ? <p>Open the updated Studio desktop app to manage connectors.</p> : <>
          <p className="text-xs text-muted">Enabled servers are available across projects in new Claude Code and Codex sessions. Restart Studio to refresh existing connections.</p>
          {entries.map(item=><div key={item.name} className="flex gap-2 items-center rounded bg-panel2 p-2">
            <input aria-label={"Enable "+item.name} type="checkbox" checked={item.enabled} disabled={busy} onChange={()=>change("toggle",item.name)}/>
            <span className="truncate flex-1">{item.name}</span><span className="text-xs text-muted">{item.type}</span>
            <button disabled={busy} title="Remove connector" className="hover:text-danger" onClick={()=>change("remove",item.name)}><Trash2 size={14}/></button>
          </div>)}
          <label className="block text-xs">Paste one MCP server configuration
            <textarea autoFocus spellCheck={false} rows={9} className="input w-full mt-2 text-xs font-mono" placeholder={example} value={draft} onChange={e=>setDraft(e.target.value)}/>
          </label>
          <p className="text-xs text-muted">Use command, args and optional env for a local server, or url for HTTP. Only install trusted servers. Configuration and environment values are stored locally in plain text.</p>
          {error && <p className="text-danger text-xs break-words">{error}</p>}
          <button disabled={busy || !draft.trim()} className="btn-primary disabled:opacity-40" onClick={()=>change("install",draft)}>Review and install</button>
        </>}
      </div>
    </div>,document.body)}
  </>;
}
