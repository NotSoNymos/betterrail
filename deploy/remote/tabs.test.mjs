import vm from "node:vm";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
const fields={};const storage={getItem:k=>storage[k]};
const layout={frame:{center:{kind:"split",children:[{kind:"group",id:"first"},{kind:"group",id:"second"}]}},viewsByWorkspace:{w:{groups:{second:{tabs:[{kind:"chat",sessionId:"s2"}]},first:{tabs:[{kind:"chat",sessionId:"s",name:"SECRET"},{kind:"file",path:"SECRET"},{kind:"chat",sessionId:"out"},{kind:"chat",sessionId:"s3"}]}}}}};
const key='thinkrail:workbench:["http://localhost:24242","id"]';
storage[key]=JSON.stringify(layout);
storage["betterrail.chatGroups.v1"]=JSON.stringify([{id:"group",title:"Group",color:3,folded:true,members:["s","s3"]}]);
const window={addEventListener(){}};window.top=window;
let sync,rows;
vm.runInNewContext(readFileSync(new URL('./tabs.user.js', import.meta.url),'utf8'),{window,console,location:{port:"24242",origin:"http://localhost:24242"},localStorage:storage,sessionStorage:{getItem:()=>"id"},fetch:async(url,{body})=>{assert(!body.includes("SECRET"));rows=JSON.parse(body);return {ok:true}},AbortSignal,setInterval:f=>sync=f});
await new Promise(r=>setImmediate(r))
assert.deepEqual(rows.map(x=>x.sessionId),["s","s3","out","s2"])
assert.equal(rows[1].group.folded,true)
layout.viewsByWorkspace.w.groups.first.tabs=[]
storage[key]=JSON.stringify(layout)
await sync()
assert.deepEqual(rows.map(x=>x.sessionId),["s2"])
console.log("browser projection OK")
