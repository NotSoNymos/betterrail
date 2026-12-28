import type { IntercomLine } from "@thinkrail/contracts";

function record(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function label(v: unknown) {
	return typeof v === "string" ? v.trim() : "";
}

export function intercomLines(branch: readonly unknown[]): IntercomLine[] {
	const rows: IntercomLine[] = [];
	let budget = 400000;
	for (let i = branch.length - 1; i >= 0 && rows.length < 300 && budget > 0; i--) {
		const entry = record(branch[i]);
		const incoming = entry.type === "custom_message" && entry.customType === "intercom_message";
		if (!incoming && !(entry.type === "custom" && entry.customType === "intercom_sent")) continue;
		const data = record(incoming ? entry.details : entry.data);
		const message = record(data.message);
		const from = record(data.from);
		const peer = incoming
			? label(from.name) || label(from.id) || label(data.from)
			: label(data.to) || label(record(data.to).name);
		const body = label(message.text) || label(data.bodyText) || label(data.message);
		if (!body || !peer) continue;
		const limit = Math.min(32000, budget);
		const text = body.length > limit ? `${body.slice(0, limit)}…` : body;
		budget -= text.length;
		const replyTo = label(message.replyTo) || label(data.replyTo);
		rows.push({
			id: (label(data.messageId) || label(message.id) || label(entry.id) || String(i)).slice(
				0,
				256,
			),
			incoming,
			peer: peer.slice(0, 160),
			text,
			at: Date.parse(label(entry.timestamp)) || 0,
			...(replyTo ? { replyTo: replyTo.slice(0, 256) } : {}),
		});
	}
	return rows.reverse();
}
