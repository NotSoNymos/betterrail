import { expect, test } from "@playwright/test";
import { openWorkspaceChat } from "./fixtures/app";

test("chat groups, warm tabs and Intercom replies", async ({ page }) => {
	test.setTimeout(60000);
	page.setDefaultTimeout(9000);
	await page.setViewportSize({ width: 1360, height: 800 });
	const lines = [
		{
			id: "1",
			at: 1766916600000,
			peer: "Compiler",
			incoming: false,
			text: "Проверь, почему две сборки дают разные DLL.",
		},
		{
			id: "2",
			at: 1766916660000,
			peer: "Compiler",
			incoming: true,
			replyTo: "1",
			text: "Нашёл различие в путях к исходникам. Добавил PathMap и повторил сборку.",
		},
		{
			id: "3",
			at: 1766916720000,
			peer: "Review",
			incoming: true,
			text: "Обе сборки совпали. В Release осталось проверить время запуска.",
		},
		{
			id: "4",
			at: 1766916780000,
			peer: "Review",
			incoming: false,
			replyTo: "3",
			text: "Оставим проверку Release отдельным шагом перед слиянием.",
		},
	];
	await page.routeWebSocket("**/*", (socket) => {
		const server = socket.connectToServer();
		socket.onMessage((frame) => {
			if (typeof frame === "string" && frame.includes("session.intercom")) {
				const req = JSON.parse(frame);
				if (req.method === "session.intercom") {
					socket.send(JSON.stringify({ id: req.id, ok: true, result: lines }));
					return;
				}
			}
			server.send(frame);
		});
	});
	await openWorkspaceChat(page);
	const strip = page.getByTestId("center-tab-strip").first();
	const tabs = strip.locator('[data-testid="editor-tab"][data-kind="chat"]');
	const capture = async (name: string) => {
		await page.screenshot({
			path: test.info().outputPath(`r8-${name}.png`),
			animations: "disabled",
		});
	};
	await capture("before");
	await page.getByTestId("intercom-open").click();
	await expect(page.getByRole("log").filter({ hasText: "PathMap" })).toBeVisible();
	await capture("intercom");
	await page.keyboard.press("Escape");
	const original = await page.getByTestId("chat-view").elementHandle();
	await tabs.first().click({ button: "right" });
	await page.getByText("New chat group", { exact: true }).click();
	await page.getByRole("dialog").locator("input").fill("Сборка");
	await page.getByRole("dialog").locator("input").press("Enter");
	const chip = page.getByTestId("chat-group").first();
	await expect(chip).toBeVisible();
	await strip.getByTestId("new-chat").click();
	await expect(tabs).toHaveCount(2);
	await tabs.last().click({ button: "right" });
	await page.getByRole("menuitem").filter({ hasText: "Move to · Сборка" }).click();
	await strip.getByTestId("new-chat").click();
	await expect(tabs).toHaveCount(3);
	await chip.click();
	await expect(tabs).toHaveCount(1);
	await chip.click();
	await expect(tabs).toHaveCount(3);
	await chip.click({ button: "right" });
	await page.getByRole("menuitem", { name: "Violet" }).click();
	await chip.click({ button: "right" });
	await capture("groups");
	await page.keyboard.press("Escape");
	await strip.getByTestId("chat-switcher").click();
	await capture("switcher");
	await page.keyboard.press("Escape");
	await tabs.first().click();
	await expect.poll(async () => original?.evaluate((el) => el.isConnected)).toBe(true);
	await expect(page.getByTestId("chat-view")).toHaveCount(1);
	await page.locator('[data-testid="intercom-open"]:visible').first().click();
	await expect(page.getByRole("log").filter({ hasText: "PathMap" })).toBeVisible();
	await capture("thread");
	await page.getByRole("combobox", { name: "All participants" }).selectOption("Review");
	await expect(page.getByRole("log").filter({ hasText: "PathMap" })).toHaveCount(0);
});
