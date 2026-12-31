import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invite, parse } from "./remote.mjs";
import { endpoint, identity, random } from "./tunnel.mjs";

test("device identity persists outside the checkout", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "betterrail-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(identity(dir).pin, identity(dir).pin);
});
test("invitation roundtrip excludes the host credential and expires", () => {
	const host = { url: "wss://relay.example.org", id: { pin: random() }, token: random() };
	const qr = invite(host);
	assert.deepEqual(parse(qr.text), {
		url: host.url,
		pin: host.id.pin,
		secret: qr.secret,
		expires: qr.expires,
	});
	assert.equal(Buffer.from(qr.text.slice(4), "base64url").toString().includes(host.token), false);
	assert.throws(() => parse(invite(host, -1).text));
});
test("relay endpoint requires secure WebSockets without userinfo", () => {
	assert.throws(() => endpoint("ws://relay.example.org"));
	assert.throws(() => endpoint("wss://secret@relay.example.org"));
});

import { readFileSync, writeFileSync } from "node:fs";
import { access, grant } from "./access.mjs";
import { approve, review } from "./approval.mjs";
import { logger } from "./security.mjs";

test("scope is derived from engine membership; roles are enforced and params rebuilt", () => {
	assert.throws(() => access({ role: "root", scope: "*" }));
	const p = { sessionId: "s", workspaceId: "w", text: "hello", extra: true };
	for (const role of ["viewer", "operator", "developer"]) {
		const a = access({ role, scope: "p" });
		a.filter("project.list", {}, [{ id: "p" }, { id: "private" }]);
		assert.equal(a.request("workspace.list", { projectId: "private" }), undefined);
		a.filter("workspace.list", { projectId: "p" }, [{ id: "w", projectId: "p" }]);
		a.filter("session.list", p, [p]);
		assert.equal(a.request("chat.create", {}), undefined);
		assert.equal(a.request("session.nudge", { ...p, text: " /test" }), undefined);
		assert.equal(!!a.request("session.nudge", p), role === "developer");
		assert.equal(!!a.request("session.abort", p), role !== "viewer");
		assert.deepEqual(a.request("session.getMessages", p), { sessionId: "s", workspaceId: "w" });
		assert.equal(a.push("pi.event", { ...p, workspaceId: "other" }), undefined);
		a.push("session.deleted", p);
		assert.equal(a.request("session.getMessages", p), undefined);
	}
});
test("local approval succeeds only once, cancellation fails closed", {
	timeout: 3000,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "br-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const device = "abcdef123456";
	for (const answer of ["YES", "NO"]) {
		const decision = approve(dir, new AbortController().signal, device, "p", { text: "test" });
		await review(dir, device, async () => answer);
		assert.equal(await decision, answer === "YES");
	}
	const ac = new AbortController();
	const cancelled = approve(dir, ac.signal, device, "p", {});
	ac.abort();
	assert.equal(await cancelled, false);
});
test("log rotation and rate cap", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "br-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "security.log");
	writeFileSync(path, Buffer.alloc(1048576));
	const log = logger(dir);
	for (let i = 0; i < 32; i++) log("deny");
	assert.equal(readFileSync(`${path}.1`).length, 1048576);
	assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 16);
});

test("old grants never acquire direct prompt authority implicitly", () => {
	assert.equal(access({ role: "developer", scope: "p" }).directPrompts, false);
	assert.equal(access(grant("developer", "p")).directPrompts, true);
	for (const role of ["operator", "viewer"]) {
		assert.equal(access({ ...grant(role, "p"), directPrompts: true }).directPrompts, false);
	}
});

test("Intercom includes only conversation fields and reply metadata", () => {
	const a=access({role: "viewer", scope: "p"});
	const p={workspaceId: "w", sessionId: "s"};
	a.filter("project.list", {}, [{id: "p"}]);
	a.filter("workspace.list", {projectId: "p"}, [{id: "w", projectId: "p"}]);
	a.filter("session.list", p, [p]);
	const line={incoming: true, peer: "Review", text: "OK", at: 1720000000000, id: "b", replyTo: "a"};
	assert.ok(a.request("session.intercom", p));
	assert.deepEqual(a.filter("session.intercom", p, [{...line, private: "hide"}]), [line]);
	assert.equal(a.request("session.intercom", {...p, workspaceId: "other"}), undefined);
});

import net from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { serveMobile, visibleMessages, pageDelta, historyDelta, selectedSpaces } from "./mobile.mjs";

test("Intercom filtering preserves normal text and unrelated custom messages", () => {
	const plain = {role:"user", content:"intercom_message"};
	const custom = {role:"custom", customType:"other",content:"keep"};
	const text = {type:"text",text:"Summary"};
	assert.deepEqual(visibleMessages([
		plain, custom, {role:"custom",customType:"intercom_message",content:"private"},
		{role:"assistant",content:[text,{type:"toolCall",name:"intercom_send"}]},
		{role:"toolResult",toolName:"intercom_send",content:"sent"}
	]), [plain, custom, {role:"assistant",content:[text]}]);
	const diff = pageDelta("session.getMessages",{messages:[plain,custom]},{messages:[plain]});
	assert.deepEqual(diff,{keep:1,messages:[]});
});

test("one startup call, scoped stream, deltas, no idle reads and clean unsubscribe", {timeout:5000}, async t => {
	const engine = new WebSocketServer({host:"127.0.0.1",port:0});
	await once(engine,"listening");
	const scope = {workspaceId:"w",sessionId:"s"};
	let peer, delayed, sliced;
	const calls = [], selections = [];
	const messages = [{role:"user",content:"first"}];
	const results = {
		"project.list":[{id:"p"},{id:"blocked"}],
		"workspace.list":[{id:"w",projectId:"p"}],
		"session.list":[{...scope,title:"ok",firstPrompt:"long"}],
		"session.getMessages":{summary:scope,messages},
		"todo.list":{groups:[],todos:[]},
		"session.intercom":[{peer:"Test",text:"OK"}],
	};
	engine.on("connection",ws => {
		peer = ws;
		ws.send(JSON.stringify({channel:"server.welcome",data:{protocolVersion:151}}));
		ws.on("message",raw => {
			const {method,id,params} = JSON.parse(raw);
			if (method === "workspace.list") assert.equal(params.includeDiffStats,false);
			if (!method) return;
			calls.push(method);
			if (method === "session.list") selections.push(params.sessionIds);
			if (sliced && method === "session.getMessages") {
				assert.equal(params.path, undefined);
				if (sliced === "fail") return ws.send(JSON.stringify({id,ok:false}));
				const chunk = params.previewOnly
					? {preview:{title:"Mock",content:"<b>latest</b>",svg:false}}
					: params.mobileFrom === 0
						? {mobileRows:[{role:"user",content:"hello"}],mobileNext:1}
						: {mobileRows:[{role:"assistant",content:"done"}],mockup:"Mock"};
				return ws.send(JSON.stringify({id,ok:true,result:{summary:scope,messages:[],...chunk}}));
			}
			const reply = () => ws.send(JSON.stringify({id,ok:true,result:results[method]}));
			if (id && method === "session.getMessages" && delayed === true) delayed = reply;
			else reply();
		});
	});
	const server = net.createServer(sock=>serveMobile(sock,engine.address().port,
		{pin:"test",role:"viewer",scope:"p"},{audit:()=>{}}));
	server.listen(0,"127.0.0.1");
	await once(server,"listening");
	const client = net.connect(server.address().port,"127.0.0.1");
	t.after(()=>{client.destroy();peer?.terminate();server.close();engine.close()});
	let buf=Buffer.alloc(0);
	const next=async()=>{
		while (buf.length<4 || buf.length<4+buf.readUInt32BE()) {
			const [chunk]=await once(client,"data");
			buf=Buffer.concat([buf,chunk]);
		}
		const size=buf.readUInt32BE()+4;
		const packet=JSON.parse(buf.subarray(4,size));
		buf=buf.subarray(size);
		return packet;
	};
	const send=(id,method,params={})=>{
		const bytes=Buffer.from(JSON.stringify({id,method,params}));
		const header=Buffer.alloc(4);
		header.writeUInt32BE(bytes.length);
		client.write(Buffer.concat([header,bytes]));
	};
	const event=event=>peer.send(JSON.stringify({channel:"pi.event",data:{...scope,event}}));
	assert.equal((await next()).data.livePages,1);
	send("m1","mobile.start",{projectId:"blocked"});
	const boot=(await next()).result;
	assert.deepEqual(boot.projects,[{id:"p"}]);
	assert.equal(boot.rows[0].firstPrompt,undefined);
	assert.equal(calls.length,3);
	send("m2","session.getMessages",{...scope,token:1});
	assert.deepEqual((await next()).data.result.messages,messages);
	assert.equal((await next()).ok,true);
	event({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"yes"}});
	assert.equal((await next()).data.delta,"yes");
	messages.push({role:"assistant",content:"yes"});
	event({type:"message_end",message:{role:"assistant"}});
	event({type:"agent_end"});
	const patch=(await next()).data;
	assert.equal(patch.commit,true);
	assert.equal(patch.result.keep,1);
	assert.deepEqual(patch.result.messages,[messages[1]]);
	assert.equal(calls.length,5);
	send("m3","todo.list",{...scope,token:2});
	assert.equal((await next()).data.token,2);
	assert.equal((await next()).ok,true);
	results["todo.list"].todos.push({title:"task"});
	event({type:"tool_execution_end"});
	assert.equal((await next()).data.result.todos[0].title,"task");
	send("m4","session.intercom",{...scope,token:3});
	assert.equal((await next()).data.result[0].text,"OK");
	assert.equal((await next()).ok,true);
	send("m5","mobile.leave");
	assert.equal((await next()).ok,true);
	delayed=true;
	send("m6","session.getMessages",{...scope,token:4});
	send("m7","todo.list",{...scope,token:5});
	assert.equal((await next()).ok,false);
	assert.equal((await next()).data.token,5);
	assert.equal((await next()).id,"m7");
	delayed();
	send("m8","mobile.leave");
	assert.equal((await next()).id,"m8");
	messages.splice(0,messages.length,...Array.from({length:1023},(_,i)=>({role:"user",content:String(i)})));
	send("m9","session.getMessages",{...scope,token:6,paged:true});
	const last=(await next()).data.result;
	assert.equal(last.first,523);
	assert.deepEqual(last.messages,messages.slice(-500));
	assert.equal((await next()).ok,true);
	const reads=calls.length;
	send("m10","mobile.older",{...scope,token:5,before:523});
	assert.equal((await next()).ok,false);
	send("m11","mobile.older",{...scope,token:6,before:523,workspaceId:"x"});
	assert.equal((await next()).ok,false);
	let all=last.messages, before=last.first;
	for(let i=12;before>0;i++) {
		send("m"+i,"mobile.older",{...scope,token:6,before});
		const older=await next();
		assert.equal(older.channel,"live.older");
		assert.equal(older.data.before,before);
		assert.equal(older.data.first,Math.max(0,before-50));
		all=older.data.messages.concat(all);
		before=older.data.first;
		assert.equal((await next()).ok,true);
	}
	assert.deepEqual(all,messages);
	assert.equal(calls.length,reads);
	messages.push({role:"assistant",content:"latest"});
	event({type:"message_end",message:{role:"assistant"}});
	const live=(await next()).data.result;
	assert.equal(live.keep,1023);
	assert.deepEqual(live.messages,messages.slice(-1));
	messages.splice(0,messages.length,{role:"user",content:"start"});
	for (let n=0;n<723;n++) {
		messages.push({role:"assistant",content:[{type:"toolCall",name:"read"}]},
			{role:"toolResult",toolName:"read",content:"private "+n});
	}
	messages.push({role:"assistant",content:"done"});
	event({type:"agent_end"});
	const grouped=(await next()).data.result;
	assert.equal(grouped.messages.length,3);
	assert.equal(grouped.messages[1].count,723);
	assert.equal(JSON.stringify(grouped).includes("private"),false);
	const block=grouped.messages[1].block;
	send("m28","mobile.steps",{...scope,token:6,index:1,block:"bad",offset:0});
	assert.equal((await next()).ok,false);
	send("m29","mobile.steps",{...scope,token:6,index:1,block,offset:700});
	const steps=(await next()).result.messages;
	assert.equal(steps.length,23);
	assert.equal(steps[22].content,"private 722");
	send("m30","mobile.leave");
	assert.equal((await next()).ok,true);
	const beforeSwitch=calls.length;
	results["session.list"].push(...Array.from({length:2000},(_,i)=>({...scope,sessionId:"old"+i,title:"closed"})));
	send("m31","mobile.start",{early:true,openOnly:true,active:scope});
	assert.equal((await next()).channel,"mobile.projects");
	const compact=(await next()).result;
	assert.deepEqual(compact.rows.map(r=>r.sessionId),["s"]);
	assert.equal(calls.length-beforeSwitch,3);
	assert.deepEqual(selections.at(-1),["s"]);
	send("m32","mobile.start",{reuse:true,openOnly:true,active:scope});
	assert.deepEqual((await next()).result.rows,compact.rows);
	assert.equal(calls.length-beforeSwitch,5);
	send("m33","mobile.start",{reuse:true});
	const full=(await next()).result;
	assert.equal(full.rows.length,2001);
	assert.equal(calls.length-beforeSwitch,8);
	assert.equal(selections.at(-1),undefined);
	assert.ok(JSON.stringify(full).length > JSON.stringify(compact).length * 100);
	send("m34","mobile.start",{openOnly:true});
	assert.deepEqual((await next()).result.rows,[]);
	assert.equal(calls.length-beforeSwitch,10);
	const count=calls.length;
	event({type:"message_end"});
	await new Promise(resolve=>setTimeout(resolve,220));
	assert.equal(calls.length,count);
	sliced = true;
	send("m35","session.getMessages",{...scope,token:7,paged:true});
	const page = (await next()).data.result;
	assert.equal(page.mockup,"Mock");
	assert.deepEqual(page.messages.map(m=>m.content),["hello","done"]);
	assert.equal((await next()).ok,true);
	send("m36","mobile.preview",{...scope,token:6});
	assert.equal((await next()).ok,false);
	send("m37","mobile.preview",{...scope,token:7,path:"old.html"});
	assert.equal((await next()).result.content,"<b>latest</b>");
	sliced = "fail";
	event({type:"agent_end"});
	assert.equal((await next()).channel,"live.error");
	send("m38","mobile.leave");
	assert.equal((await next()).ok,true);
});

test("page budgets keep long messages whole and rewind resets the cursor", () => {
	const rows=Array.from({length:30},()=>({role:"assistant",content:"д".repeat(48000)}));
	const w={};
	const result=historyDelta(w,{messages:rows});
	assert.equal(result.messages.length,21);
	assert.equal(result.messages[0].content.length,48000);
	w.before={messages:rows};
	assert.deepEqual(historyDelta(w,{messages:[]}),{messages:[],first:0,keep:0});
});

test("verified resume retains older pages and sends only the changed tail", () => {
	const rows = Array.from({length:1200},(_,n)=>({role:"user",content:String(n)}));
	const first = historyDelta({stamped:true},{messages:rows});
	const resume = {stamp:first.stamp,first:350,end:rows.length};
	const same = historyDelta({resume,stamped:true},{messages:rows});
	assert.equal(same.keep,850);
	assert.deepEqual(same.messages,[]);
	const last = {role:"assistant",content:"done"};
	const added = historyDelta({resume,stamped:true},{messages:[...rows,last]});
	assert.deepEqual(added.messages,[last]);
	assert.equal(added.first,350);
	assert.notEqual(added.stamp,first.stamp);
	rows[420].content = "replaced";
	const reset = historyDelta({resume,stamped:true},{messages:rows});
	assert.equal(reset.keep,0);
	assert.equal(reset.messages.length,500);
	assert.equal(reset.first,700);
});

test("only open workspaces and the selected chat within this project are indexed", () => {
	const spaces = Array.from({length:60},(_,n)=>({id:"ws"+n}));
	const tabs = [{workspaceId:"ws2"},{workspaceId:"ws2"},{workspaceId:"other"}];
	assert.deepEqual(selectedSpaces(spaces,tabs,{workspaceId:"ws4"}),[spaces[2],spaces[4]]);
	assert.deepEqual(selectedSpaces(spaces,[]),[]);
});

test("selected replies only authorize verified matches and invalidate missing requested IDs", () => {
	const a=access({role:"viewer",scope:"p"});
	a.filter("project.list",{},[{id:"p"}]);
	a.filter("workspace.list",{projectId:"p"},[{id:"w",projectId:"p"}]);
	const row=sessionId=>({workspaceId:"w",sessionId});
	const params={workspaceId:"w",sessionIds:["s","x"]};
	assert.deepEqual(a.request("session.list",params),{workspaceId:"w"});
	a.filter("session.list",{workspaceId:"w"},[row("old"),row("s")]);
	const rows=a.filter("session.list",params,[row("s"),row("closed"),{...row("x"),workspaceId:"other"}]);
	assert.deepEqual(rows.map(r=>r.sessionId),["s"]);
	a.filter("session.list",params,[]);
	assert.ok(a.request("session.getMessages",row("old")));
	for (const id of ["s","x","closed"]) assert.equal(a.request("session.getMessages",row(id)),undefined);
});
