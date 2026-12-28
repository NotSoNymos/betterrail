import { expect, test } from "bun:test";
import { intercomLines } from "./intercom";

test("projects only Intercom messages with reply linkage and no unrelated metadata", () => {
	const rows = intercomLines([
		{
			type: "custom",
			customType: "intercom_sent",
			data: { to: "Builder", messageId: "q", message: { text: "Ready?" } },
		},
		{
			type: "custom_message",
			customType: "intercom_message",
			details: {
				from: { name: "Builder", cwd: "private" },
				message: { text: "Passed", replyTo: "q", id: "a" },
			},
		},
		{ type: "custom", customType: "secret", data: { message: "private" } },
	]);
	expect(rows.map((r) => r.incoming)).toEqual([false, true]);
	expect(rows[1]?.replyTo).toBe(rows[0]?.id);
	expect(JSON.stringify(rows)).not.toContain("private");
});
