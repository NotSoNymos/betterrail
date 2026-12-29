import {expect,test} from "@playwright/test";
import {openWorkspaceChat} from "./fixtures/app";

test("desktop receives phone edits and publishes local changes",async({page})=>{
 test.setTimeout(100000);
 let ws:any, latest:any;
 const acks=new Map();
 await page.routeWebSocket("ws://127.0.0.1:942/tabs",socket=>{
   ws=socket;
   socket.onMessage(msg=>{latest=JSON.parse(String(msg));if(latest.ack)acks.set(latest.ack,latest.ok)});
 });
 await openWorkspaceChat(page);
 const strip=page.getByTestId("center-tab-strip").first();
 const tabs=strip.locator('[data-testid="editor-tab"][data-kind="chat"]');
 await expect.poll(()=>latest?.rows.length).toBe(1);
 const first=latest.rows[0];
 await strip.getByTestId("new-chat").click();
 await expect.poll(()=>latest.rows.length).toBe(2);
 const second=latest.rows[1];
 let n=0;
 async function change(row:any,op:string,fields={}) {
  const id="edit"+ ++n;
  ws.send(JSON.stringify({id,revision:latest.revision,workspaceId:row.workspaceId,sessionId:row.sessionId,op,...fields}));
  await expect.poll(()=>acks.get(id)).toBe(true);
 }
 await change(second,"before",{target:first.sessionId});
 await expect(tabs.first()).toHaveAttribute("data-session-id",second.sessionId);
 await change(first,"create",{title:"Review",color:3});
 await expect(page.getByTestId("chat-group").first()).toContainText("Review");
 const group=latest.rows.find((t:any)=>t.sessionId===first.sessionId).group;
 await change(first,"blockBefore",{target:second.sessionId});
 await expect(tabs.first()).toHaveAttribute("data-session-id",first.sessionId);
 await change(second,"join",{target:group.id});
 await change(first,"edit",{title:"Docs",color:0});
 await change(first,"fold",{folded:true});
 await expect(page.getByTestId("chat-group").first()).toContainText("Docs");
 expect(latest.rows.every((r:any)=>r.group.folded)).toBe(true);
 await change(first,"fold",{folded:false});
 await change(second,"leave");
 await change(second,"close");
 await expect(tabs).toHaveCount(1);
 await change(second,"open",{title:"Second"});
 await expect(tabs).toHaveCount(2);
});
