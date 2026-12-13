const fs = require("node:fs");
const path = require("node:path");
const file = path.resolve(process.env.ASSET_STUDIO_DATA || path.join(__dirname,"..","..","data"),"connectors.json");
const validName = name => typeof name==="string" && /^[a-zA-Z0-9_-]{1,64}$/.test(name) &&
  !["studio","blender","__proto__","prototype","constructor"].includes(name.toLowerCase());

function parse(raw){
  let data;
  try {data=JSON.parse(raw).mcpServers;} catch {}
  if (!data || typeof data!=="object" || Object.keys(data).length!==1)
    throw Error("Paste JSON containing exactly one server under mcpServers.");
  const [[name,c]]=Object.entries(data);
  if (!validName(name) || !c || typeof c!=="object") throw Error("Invalid or reserved server name.");
  if(typeof c.url==="string" && Object.keys(c).every(k=>["url","type"].includes(k)) && (!c.type || c.type==="http")){
    const url=new URL(c.url);
    if(!["https:","http:"].includes(url.protocol) || url.username || url.password)throw Error("Use an HTTP or HTTPS URL without embedded credentials.");
    return [name,{type:"http",url:url.href}];
  }
  if(typeof c.command!=="string" || !c.command.trim() || (c.type && c.type!=="stdio") ||
     Object.keys(c).some(k=>!["type","command","args","env"].includes(k)) ||
     !Array.isArray(c.args??[]) || !(c.args??[]).every(v=>typeof v==="string") ||
     typeof (c.env??{})!=="object" || Array.isArray(c.env) ||
     !Object.entries(c.env??{}).every(([k,v])=>/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v==="string"))
    throw Error("Expected command, args (array of strings), optional env (string values), or an HTTP url.");
  return [name,{type:"stdio",command:c.command,args:c.args??[],env:c.env??{}}];
}

function read(){
  try{return JSON.parse(fs.readFileSync(file,"utf8"));}
  catch(e){if(e.code==="ENOENT")return {};throw Error("Cannot read connector settings.");}
}
module.exports=async function manage(action,value,confirm){
  let items=read();
  if(action!=="list"){
    const [name,server]=action==="install"?parse(value):[value,items[value]?.server];
    if(!validName(name) || !server || !["install","remove","toggle"].includes(action))throw Error("Unknown connector.");
    const enable=action==="install" || (action==="toggle" && !items[name].enabled);
    const detail=server.type==="http"?server.url:JSON.stringify([server.command,...server.args])+"\nEnvironment keys: "+Object.keys(server.env).join(", ");
    const label=action==="remove"?"Remove":enable?"Enable":"Disable";
    const snapshot=JSON.stringify(items);
    if(!await confirm(label,name,detail))throw Error("Change cancelled.");
    items=read();
    if(snapshot!==JSON.stringify(items))throw Error("Connectors changed. Reopen this panel.");
    if(action==="remove")delete items[name];
    else items[name]={enabled:enable,server};
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file+".tmp",JSON.stringify(items,null,2),{mode:0o600});
    fs.renameSync(file+".tmp",file);
  }
  return Object.entries(items).map(([name,item])=>({name,enabled:item.enabled,type:item.server.type}));
};
