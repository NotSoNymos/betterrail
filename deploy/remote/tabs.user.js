// ==UserScript==
// @name         BetterRail · вкладки ПК на телефоне
// @version      9.5.2
// @match        http://localhost/*
// @match        http://127.0.0.1/*
// @noframes
// @grant        none
// ==/UserScript==
(() => {
    "use strict";
    if (location.port !== "24242" || window.top !== window) return;
    function project(layout, groups) {
        const owners = new Map(), tabs = [];
        for (const {id, title, color, folded, members} of groups) {
            const group = {id, title: title.slice(0, 100), color, folded};
            for (const key of members) if (!owners.has(key))
                owners.set(key, group);
        }
        const panes = [];
        function walk(node) {
            if (node.kind === "group") panes.push(node.id);
            else node.children.forEach(walk);
        }
        walk(layout.frame.center);
        for (const side of ["left", "right", "bottom"])
            for (const pane of layout.frame[side]?.groups ?? []) panes.push(pane.id);
        for (const [workspaceId, view] of Object.entries(layout.viewsByWorkspace)) {
            const seen = new Set();
            for (const pane of panes) {
                const blocks = new Map();
                for (const tab of view.groups[pane]?.tabs ?? []) {
                    if (tab.kind !== "chat" || seen.has(tab.sessionId)) continue;
                    seen.add(tab.sessionId);
                    const group = owners.get(tab.sessionId);
                    const key = group ?? tab;
                    if (!blocks.has(key)) blocks.set(key, []);
                    blocks.get(key).push({workspaceId, sessionId: tab.sessionId, group});
                }
                for (const rows of blocks.values()) tabs.push(...rows);
            }
        }
        return tabs;
    }
    let previous, sent = 0, busy = false, reported = false;
    async function sync() {
        if (busy) return;
        busy = true;
        try {
            const surface = sessionStorage.getItem("thinkrail:layout-surface-id");
            if (!surface) return;
            const prefix = "thinkrail:workbench:";
            const keys = Object.keys(localStorage).filter(k => {
                if (!k.startsWith(prefix)) return false;
                try { return JSON.parse(k.slice(prefix.length))[1] === surface; }
                catch { return false; }
            });
            const key = keys.find(k => JSON.parse(k.slice(prefix.length))[0] === location.origin)
                ?? (keys.length === 1 ? keys[0] : null);
            if (!key) return;
            const raw = localStorage.getItem(key);
            const groups = localStorage.getItem("betterrail.chatGroups.v1") || "[]";
            if (!raw || (raw === previous?.raw && groups === previous.groups && Date.now() - sent < 30000)) return;
            const body = JSON.stringify(project(JSON.parse(raw), JSON.parse(groups)));
            const res = await fetch("http://127.0.0.1:942/tabs", {
                method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
                headers: {"Content-Type":"application/json"}, body, signal: AbortSignal.timeout(5000)
            });
            if (!res.ok) throw Error();
            previous = {raw, groups};
            sent = Date.now();
            reported = false;
        } catch {
            if (!reported) console.warn("BetterRail: не удалось передать вкладки в Remote Host.");
            reported = true;
        } finally { busy = false; }
    }
    setInterval(sync, 1500);
    window.addEventListener("focus", () => { sent = 0; sync(); });
    sync();
})();
