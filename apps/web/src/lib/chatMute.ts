import { useSyncExternalStore } from "react";

const prefix = "betterrail.muted.";
const listeners = new Set<() => void>();
const fallback = new Map<string, boolean>();
function notify() {
	for (const fn of listeners) fn();
}
function changed(e: StorageEvent) {
	if (e.key === null || e.key.startsWith(prefix)) notify();
}
function subscribe(fn: () => void) {
	if (!listeners.size) window.addEventListener("storage", changed);
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
		if (!listeners.size) window.removeEventListener("storage", changed);
	};
}
export function chatMuted(id: string) {
	const local = fallback.get(id);
	if (local !== undefined) return local;
	try {
		return localStorage.getItem(prefix + id) === "1";
	} catch {
		return false;
	}
}
export function toggleChatMute(id: string) {
	const muted = !chatMuted(id);
	try {
		if (muted) localStorage.setItem(prefix + id, "1");
		else localStorage.removeItem(prefix + id);
		fallback.delete(id);
	} catch {
		fallback.set(id, muted);
	}
	notify();
}
export function useChatMuted(id: string) {
	return useSyncExternalStore(
		subscribe,
		() => chatMuted(id),
		() => false,
	);
}
export function useMutedMask(ids: string[]) {
	return useSyncExternalStore(
		subscribe,
		() => ids.map((id) => (chatMuted(id) ? "1" : "0")).join(""),
		() => "",
	);
}
