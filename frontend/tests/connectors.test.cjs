const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
process.env.ASSET_STUDIO_DATA = fs.mkdtempSync(path.join(require("node:os").tmpdir(),"studio-connectors-"));
const manage = require("../electron/connectors.cjs");
test("approval, disabled entries, summary privacy and removal", async () => {
  const local = JSON.stringify({mcpServers:{local:{command:"demo",args:["run"],env:{TOKEN:"secret"}}}});
  await assert.rejects(manage("install",local,()=>false));
  assert.deepEqual(await manage("list"),[]);
  await assert.rejects(manage("install",local.replace("local","studio"),()=>true));
  await assert.rejects(manage("install",local.replace("local","__proto__"),()=>true));
  const result = await manage("install",local,(label,name,detail)=>!detail.includes("secret"));
  assert.deepEqual(result,[{name:"local",enabled:true,type:"stdio"}]);
  assert.equal((await manage("toggle","local",()=>true))[0].enabled,false);
  assert.deepEqual(await manage("remove","local",()=>true),[]);
  fs.unlinkSync(path.join(process.env.ASSET_STUDIO_DATA,"connectors.json"));
  fs.rmdirSync(process.env.ASSET_STUDIO_DATA);
});
