const el = (id) => document.getElementById(id);
const form = el("permissions"),
	fields = form.elements;
let key = "",
	state,
	editing,
	rendered = "",
	revision = 0,
	refreshing = false;
const main = document.querySelector("main");
function error(message = "") {
	el("error").textContent = message;
	el("error").hidden = !message;
}
function lock() {
	key = "";
	state = null;
	revision++;
	rendered = "";
	main.hidden = true;
	el("login").hidden = false;
	el("lock").hidden = true;
	el("devices").replaceChildren();
	el("projects").replaceChildren();
	el("qr").removeAttribute("src");
	form.hidden = true;
	for (const item of document.forms) item.reset();
}
async function request(op, fields = {}) {
	const response = await fetch("/api", {
		method: "POST",
		cache: "no-store",
		credentials: "omit",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify({ op, ...fields }),
		signal: AbortSignal.timeout(8000),
	});
	if (response.status === 401) {
		lock();
		throw new Error(op === "login" ? "Проверьте код управления." : "Войдите снова.");
	}
	if (response.status === 429) throw new Error("Слишком много попыток. Подождите минуту.");
	if (!response.ok)
		throw new Error(
			op === "projects"
				? "Откройте BetterRail на порту службы."
				: "Проверьте настройки и доступность службы.",
		);
	return response.json();
}
function node(tag, text, style = "") {
	const n = document.createElement(tag);
	n.textContent = text;
	n.className = style;
	return n;
}
function button(label, fn, style = "") {
	const b = node("button", label, style);
	b.type = "button";
	b.onclick = fn;
	return b;
}
async function command(op, body = {}) {
	const seq = ++revision;
	if (op !== "state") error();
	try {
		const result = await request(op, body);
		if (seq !== revision || !key) return;
		state = result;
		if (op !== "state") form.hidden = true;
		render();
	} catch (e) {
		if (seq === revision || !key) error(e.message);
	}
}
function drawDevices(devices) {
	const list = el("devices");
	list.replaceChildren();
	if (!devices.length) list.append(node("p", "Пока нет подключённых устройств."));
	for (const d of devices) {
		const card = node("article", ""),
			row = node("div", "", "row"),
			actions = node("div", "", "actions");
		const expired = !d.expires || d.expires <= Date.now();
		row.append(
			node("strong", d.id.match(/.{4}/g).join(" ")),
			node(
				"span",
				expired ? "Истёк" : d.connected ? "На связи" : "Офлайн",
				d.connected ? "online" : "",
			),
		);
		card.append(
			row,
			node(
				"p",
				[
					d.role || "—",
					d.scope === "*" ? "Все проекты" : d.scope,
					d.expires ? new Date(d.expires).toLocaleDateString("ru-RU") : "",
				]
					.filter(Boolean)
					.join(" · "),
			),
		);
		if (d.role === "developer")
			card.append(node("p", d.direct ? "Прямая отправка" : "Подтверждение на ПК"));
		if (!expired && d.role !== "browser") actions.append(button("Права", () => edit(d)));
		const revoke = button(
			"Отозвать",
			() => {
				actions.replaceChildren(
					button("Подтвердить отзыв", () => command("revoke", { id: d.id }), "danger"),
					button("Отмена", () => drawDevices(devices)),
				);
			},
			"danger",
		);
		actions.append(revoke);
		card.append(actions);
		list.append(card);
	}
}
function render() {
	main.hidden = false;
	el("login").hidden = true;
	el("lock").hidden = false;
	const { enabled, relay, devices, pair, port } = state;
	const count = devices.filter((d) => d.connected).length;
	el("summary").textContent = enabled
		? `Включено · на связи ${count}`
		: relay
			? "Доступ выключен"
			: "Настройте Relay";
	el("summary").className = enabled ? "online" : "";
	el("target").textContent = `${relay || "Адрес не задан"} · ПК 127.0.0.1:${port}`;
	el("toggle").hidden = !relay;
	el("toggle").textContent = enabled ? "Отключить всех" : "Включить";
	el("toggle").className = enabled ? "danger" : "";
	el("add").disabled = !enabled || !!pair;
	if (!relay) el("config").open = true;
	if (!el("config").open) el("relay").elements.url.value = relay;
	const signature = JSON.stringify(devices);
	if (rendered !== signature) {
		rendered = signature;
		drawDevices(devices);
	}
	el("pairing").hidden = !pair;
	if (pair?.qr) {
		if (el("qr").getAttribute("src") !== pair.qr) el("qr").src = pair.qr;
	} else el("qr").removeAttribute("src");
	el("qr").hidden = !pair?.qr;
	if (!pair) {
		el("pairing").reset();
		return;
	}
	form.hidden = true;
	const done = ["failed", "done"].includes(pair.status);
	el("phase").textContent = {
		scan: "Отсканируйте код в BetterRail Mobile",
		confirm: "Сверьте устройство",
		saving: "Проверка…",
		done: "Телефон подключён",
		failed: "Не удалось подключиться. Проверьте Relay, код и срок приглашения.",
	}[pair.status];
	el("countdown").textContent = done
		? ""
		: `Осталось ${Math.max(0, Math.ceil((pair.expires - Date.now()) / 1000))} с`;
	el("challenge").hidden = el("confirm").hidden = pair.status !== "confirm";
	el("cancel").textContent = done ? "Готово" : "Отмена";
}
async function edit(d) {
	error();
	editing = d?.id;
	form.hidden = false;
	el("editing").textContent = d ? `Права · ${d.id}` : "Новое устройство";
	el("apply").textContent = d ? "Сохранить права" : "Создать QR-код";
	fields.role.value = d?.role || "viewer";
	fields.all.checked = d?.scope === "*";
	fields.role.onchange();
	fields.all.onchange();
	const projects = el("projects");
	projects.replaceChildren(node("p", "Загрузка…"));
	try {
		const data = await request("projects");
		if (!key || editing !== d?.id) return;
		projects.replaceChildren();
		for (const p of data.projects) {
			const label = node("label", "", "choice"),
				input = node("input", "");
			input.type = "checkbox";
			input.value = p.id;
			input.checked = d?.scope?.split(",").includes(p.id) ?? false;
			label.append(input, document.createTextNode(p.name || p.id));
			projects.append(label);
		}
		if (!data.projects.length) projects.append(node("p", "Сначала откройте проект на ПК."));
	} catch (e) {
		projects.replaceChildren(node("p", e.message));
	}
}
fields.role.onchange = () => {
	el("warning").hidden = fields.role.value !== "developer";
};
fields.all.onchange = () => {
	el("projects").hidden = fields.all.checked;
};
form.onsubmit = (e) => {
	e.preventDefault();
	const scope = fields.all.checked
		? "*"
		: Array.from(el("projects").querySelectorAll("input:checked"), (n) => n.value).join(",");
	if (!scope) return error("Выберите хотя бы один проект.");
	void command(editing ? "grant" : "invite", { id: editing, role: fields.role.value, scope });
};
el("login").onsubmit = async (e) => {
	e.preventDefault();
	error();
	const password = e.target.elements.password.value.trim();
	e.target.reset();
	try {
		key = (await request("login", { password })).key;
		await command("state");
	} catch (e) {
		error(e.message);
	}
};
el("relay").onsubmit = async (e) => {
	e.preventDefault();
	const { url, token } = e.target.elements;
	const data = { url: url.value.trim(), token: token.value.trim() };
	token.value = "";
	el("config").open = false;
	await command("configure", data);
};
el("toggle").onclick = () => command(state.enabled ? "disable" : "enable");
el("add").onclick = () => edit();
el("back").onclick = () => {
	form.hidden = true;
	error();
};
el("cancel").onclick = () => command("cancel");
el("pairing").onsubmit = (e) => {
	e.preventDefault();
	const code = e.target.elements.code.value.replaceAll(" ", "").toLowerCase();
	if (!/^[a-f0-9]{12}$/.test(code)) return error("Введите 12 символов с телефона.");
	void command("confirm", { code });
};
el("lock").onclick = () => {
	void request("logout").catch(() => {});
	lock();
	error();
};
setInterval(async () => {
	if (!key || refreshing || document.hidden) return;
	refreshing = true;
	try {
		await command("state");
	} finally {
		refreshing = false;
	}
}, 1000);

if (window.parent !== window) {
	const ready = () => window.parent.postMessage("betterrail-panel-ready", "*");
	window.addEventListener("message", (event) => {
		if (event.source === window.parent && event.data === "betterrail-panel-check") ready();
	});
	ready();
}
