const levels = ["viewer", "operator", "developer"];
const valid = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const state = (s) =>
	s && {
		...pick(s, ["execution", "runId", "queuedCount", "modelPaused", "loopPaused"]),
		needsInput: s.needsInput ? pick(s.needsInput, ["kind", "toolCallId"]) : null,
	};
const summary = (s) => ({
	...pick(s, ["sessionId", "workspaceId", "title", "firstPrompt", "updatedAt"]),
	model: s.model ? { name: s.model.name } : null,
	state: state(s.state),
});
const space = (w) => pick(w, ["id", "projectId", "name", "kind"]);
export function policy(role, scope) {
	if (!levels.includes(role) || typeof scope !== "string")
		throw new Error("Specify a role and project IDs");
	const ids = scope.split(",");
	if (scope !== "*" && (!ids.every(valid) || ids.length > 128))
		throw new Error("Invalid project scope");
	return { role, scope };
}

// Only explicit enrollment or re-grant can enable unattended prompts.
export function grant(role, scope) {
	return { ...policy(role, scope), directPrompts: role === "developer" };
}

export function access(record) {
	const { role, scope } = policy(record.role, record.scope);
	const directPrompts = role === "developer" && record.directPrompts === true;
	const allowed = new Set(scope.split(","));
	const projects = new Set(),
		spaces = new Map(),
		sessions = new Map();
	const all = scope === "*";
	function hasSpace(id) {
		return valid(id) && projects.has(spaces.get(id));
	}
	function hasSession(id) {
		return valid(id) && hasSpace(sessions.get(id));
	}
	function removeSpace(w) {
		spaces.delete(w);
		for (const [id, ws] of sessions) if (ws === w) sessions.delete(id);
	}
	function request(method, p) {
		if (!p || Array.isArray(p) || typeof p !== "object") return;
		const w = p.workspaceId,
			id = p.sessionId;
		switch (method) {
			case "project.list":
			case "session.stateList":
				return {};
			case "workspace.list":
				if (projects.has(p.projectId)) return { projectId: p.projectId };
				break;
			case "session.list":
				if (hasSpace(w)) return { workspaceId: w };
				break;
			case "chat.create":
				if (all && role === "developer") return {};
				break;
			case "session.create":
				if (hasSpace(w) && role === "developer") return { workspaceId: w };
				break;
			case "session.toggleModelPause":
				if (
					role !== "viewer" &&
					hasSession(id) &&
					typeof p.paused === "boolean" &&
					(p.runId === null || valid(p.runId))
				)
					return { sessionId: id, runId: p.runId, paused: p.paused };
				break;
			case "session.abort":
				if (role !== "viewer" && hasSession(id)) return { sessionId: id };
				break;
			case "session.getMessages":
			case "todo.list":
			case "session.intercom":
			case "session.nudge": {
				if (!hasSession(id) || sessions.get(id) !== w) return;
				const params = { workspaceId: w, sessionId: id };
				if (method === "session.nudge") {
					if (
						role !== "developer" ||
						typeof p.text !== "string" ||
						!p.text.trim() ||
						p.text.length > 32000 ||
						p.text.trimStart().startsWith("/") ||
						p.text.trimStart().startsWith("[thinkrail:todo-nudge]")
					)
						return;
					params.text = p.text;
				}
				return params;
			}
		}
	}
	function filter(method, p, r) {
		switch (method) {
			case "project.list": {
				projects.clear();
				const rows = r.filter((x) => valid(x.id) && (all || allowed.has(x.id)));
				for (const x of rows) projects.add(x.id);
				for (const [w, project] of spaces) if (!projects.has(project)) removeSpace(w);
				return rows.map((x) => pick(x, ["id", "name", "kind"]));
			}
			case "workspace.list": {
				if (!projects.has(p.projectId)) return [];
				const rows = r.filter((x) => valid(x.id) && x.projectId === p.projectId);
				const ids = new Set(rows.map((w) => w.id));
				for (const [w, project] of spaces)
					if (project === p.projectId && !ids.has(w)) removeSpace(w);
				for (const w of rows) spaces.set(w.id, p.projectId);
				return rows.map(space);
			}
			case "session.list": {
				if (!hasSpace(p.workspaceId)) return [];
				const selected = p.sessionIds ? new Set(p.sessionIds) : undefined;
				for (const [id, w] of sessions)
					if (w === p.workspaceId && (!selected || selected.has(id))) sessions.delete(id);
				const rows = r.filter((s) => valid(s.sessionId) && s.workspaceId === p.workspaceId &&
					(!selected || selected.has(s.sessionId)));
				for (const s of rows) sessions.set(s.sessionId, p.workspaceId);
				return rows.map(summary);
			}
			case "session.stateList":
				return r
					.filter(
						(s) =>
							hasSession(s.sessionId) &&
							sessions.get(s.sessionId) === s.workspaceId &&
							spaces.get(s.workspaceId) === s.projectId,
					)
					.map((s) => ({ sessionId: s.sessionId, state: state(s.state) }));
			case "chat.create":
			case "session.create": {
				const w = method === "chat.create" ? r.workspace.id : p.workspaceId;
				if (method === "chat.create" && all) {
					projects.add(r.workspace.projectId);
					spaces.set(w, r.workspace.projectId);
				}
				if (!valid(r.sessionId) || !hasSpace(w)) throw new Error("Unexpected session");
				sessions.set(r.sessionId, w);
				return { workspace: { id: w }, sessionId: r.sessionId };
			}
			case "session.getMessages":
				if (
					!hasSession(p.sessionId) ||
					r.summary.sessionId !== p.sessionId ||
					r.summary.workspaceId !== p.workspaceId
				)
					throw new Error("Unexpected scope");
				return { summary: summary(r.summary), messages: r.messages };
			case "todo.list": {
				const items = (t) => t.map((x) => pick(x, ["title", "status"]));
				return {
					todos: items(r.todos),
					groups: r.groups.map((g) => ({ title: g.title, todos: items(g.todos) })),
				};
			}
			case "session.intercom":
				return r.map((x) => pick(x, ["incoming", "peer", "text", "at", "id", "replyTo"]));
			case "session.nudge":
				return { disposition: "accepted" };
			default:
				return {};
		}
	}
	function push(channel, d) {
		if (channel === "server.welcome")
			return {
				protocolVersion: d.protocolVersion,
				role,
				directPrompts,
				allProjects: all,
				security: 2,
			};
		if (channel === "project.updated") return {};
		if (channel === "workspace.removed") {
			const w = d.workspaceId ?? d.id;
			if (!hasSpace(w)) return;
			removeSpace(w);
			return {};
		}
		if (channel === "workspace.created") return projects.has(d.projectId) ? {} : undefined;
		if (channel === "session.created") return hasSpace(d.workspaceId) ? {} : undefined;
		if (!hasSession(d.sessionId)) return;
		const workspace = sessions.get(d.sessionId);
		if (d.workspaceId && d.workspaceId !== workspace) return;
		if (d.projectId && d.projectId !== spaces.get(workspace)) return;
		if (channel === "session.deleted") sessions.delete(d.sessionId);
		if (channel === "pi.event") return d;
		return { sessionId: d.sessionId, state: state(d.state) };
	}
	return { directPrompts, request, filter, push, project: (w) => spaces.get(w) };
}
