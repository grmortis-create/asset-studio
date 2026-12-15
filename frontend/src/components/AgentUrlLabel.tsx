import { useEffect, useState } from "react";
import { api } from "../api/client";
import { pollWhileVisible } from "./ui";

export function AgentUrlLabel({ projectId, rootPath }: { projectId: string; rootPath:string }) {
  const [url,setUrl]=useState("");
  useEffect(()=>{
    let live=true;
    setUrl("");
    const stop=pollWhileVisible(async()=>{
      try {
        const {entries}=await api.wsEntries(rootPath,projectId,true);
        if(live)setUrl(entries.find(e=>e.dev?.url)?.dev.url||"");
      }catch{if(live)setUrl("");}
    },6000);
    return ()=>{live=false;stop();};
  },[projectId,rootPath]);
  return <span className="flex items-center gap-1" title={url||"Find a local app"}>
    {url&&<span className="h-1.5 w-1.5 rounded-full bg-ok"/>}
    {url ? "localhost:"+new URL(url).port : "localhost"}
  </span>;
}
