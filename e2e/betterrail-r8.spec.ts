import { expect, test } from "@playwright/test";
import { openWorkspaceChat } from "./fixtures/app";

test("chat groups, warm tabs and Intercom replies", async ({ page }) => {
	test.setTimeout(90000);
	await page.setViewportSize({width:1360,height:800});
	const lines = [
		{id:"1",at:1766916600000,peer:"Compiler",incoming:false,text:"Проверь, почему две сборки дают разные DLL."},
		{id:"2",at:1766916660000,peer:"Compiler",incoming:true,replyTo:"1",text:"Нашёл различие в путях к исходникам. Добавил PathMap и повторил сборку."},
		{id:"3",at:1766916720000,peer:"Review",incoming:true,text:"Обе сборки совпали. В Release осталось проверить время запуска."},
		{id:"4",at:1766916780000,peer:"Review",incoming:false,replyTo:"3",text:"Оставим проверку Release отдельным шагом перед слиянием."},
	];
	await page.routeWebSocket("**/*", socket=>{
		const server=socket.connectToServer();
		socket.onMessage(frame=>{
			if(typeof frame==="string" && frame.includes("session.intercom")){
				const req=JSON.parse(frame);
				if(req.method==="session.intercom"){
					socket.send(JSON.stringify({id:req.id,ok:true,result:lines}));
					return;
				}
			}
			server.send(frame);
		});
	});
	await openWorkspaceChat(page);
	const strip=page.getByTestId("center-tab-strip").first();
	const tabs=strip.locator('[data-testid="editor-tab"][data-kind="chat"]');
	const capture=async (name:string)=>{
		if(process.env.R8_SHOTS)await page.screenshot({path:"r8-shots/"+name+".png",animations:"disabled"});
	};
	await capture("before");
	await tabs.first().click({button:"right"});
	await page.getByText("New chat group",{exact:true}).click();
	await page.getByRole("dialog").locator("input").fill("Сборка");
	await page.getByRole("dialog").locator("input").press("Enter");
	const chip=page.getByTestId("chat-group").first();
	await expect(chip).toBeVisible();
	await strip.getByTestId("new-chat").click();
	await expect(tabs).toHaveCount(2);
	await tabs.last().click({button:"right"});
	await page.getByRole("menuitem").filter({hasText:"Move to · Сборка"}).click();
	await strip.getByTestId("new-chat").click();
	await expect(tabs).toHaveCount(3);
	await chip.click();
	await expect(tabs).toHaveCount(1);
	await chip.click();
	await expect(tabs).toHaveCount(3);
	await chip.click({button:"right"});
	await page.getByRole("menuitem",{name:"Violet"}).click();
	await chip.click({button:"right"});
	await capture("groups");
	await page.keyboard.press("Escape");
	await tabs.first().click();
	await page.locator('[data-testid="intercom-open"]:visible').first().click();
	await expect(page.getByRole("log").filter({hasText:"PathMap"})).toBeVisible();
	await capture("intercom");
	await page.getByRole("combobox").filter({visible:true}).last().selectOption("Review");
	await expect(page.getByRole("log").filter({hasText:"PathMap"})).toHaveCount(0);
});
