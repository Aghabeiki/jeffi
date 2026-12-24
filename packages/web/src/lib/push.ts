/**
 * Web Push in the browser: subscribe this device with the agent's VAPID key and hand the subscription to the agent.
 * Works on desktop browsers and on an installed PWA (iOS only delivers push to a PWA added to the home screen).
 */
import type { PushSubscriptionJson } from "@jeffi/shared/protocol";
import { useEffect, useRef } from "react";
import type { Controller } from "../state/controller.ts";
import { appPath, basePrefix } from "./base-url.ts";

export type PushState = "unsupported" | "needs_install" | "denied" | "off" | "on";

/** Tells every view of the push state (sidebar switch, Get started checklist) that it changed on this device. */
const pushEvents = typeof EventTarget === "undefined" ? null : new EventTarget();

export function onPushChange(fn: () => void): () => void {
	pushEvents?.addEventListener("change", fn);
	return () => pushEvents?.removeEventListener("change", fn);
}

export function pushChanged(): void {
	pushEvents?.dispatchEvent(new Event("change"));
}

/** Under a sub-path (Home Assistant Ingress, whose `/api/hassio_ingress/<token>/` rotates) the root-scoped service worker is off, so push is unsupported. */
export function pushSupported(): boolean {
	if (basePrefix() !== "") return false;
	return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function standalone(): boolean {
	return window.matchMedia?.("(display-mode: standalone)").matches === true || (navigator as { standalone?: boolean }).standalone === true;
}

function isIos(): boolean {
	return /iPad|iPhone|iPod/.test(navigator.userAgent);
}

async function registration(): Promise<ServiceWorkerRegistration | undefined> {
	if (!pushSupported()) return undefined;
	const existing = await navigator.serviceWorker.getRegistration();
	return existing ?? navigator.serviceWorker.register(appPath("/sw.js"));
}

export async function pushState(): Promise<PushState> {
	if (basePrefix() !== "") return "unsupported";
	if (!pushSupported()) return isIos() && !standalone() ? "needs_install" : "unsupported";
	if (Notification.permission === "denied") return "denied";
	const reg = await navigator.serviceWorker.getRegistration();
	const sub = await reg?.pushManager.getSubscription();
	return sub ? "on" : "off";
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
	const pad = "=".repeat((4 - (base64url.length % 4)) % 4);
	const raw = atob((base64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
	const out = new Uint8Array(new ArrayBuffer(raw.length));
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

/** Ask permission (must run from a click), subscribe, and register the subscription with the agent. */
export async function enablePush(ctl: Controller): Promise<PushState> {
	const reg = await registration();
	if (!reg) return pushState();
	const permission = await Notification.requestPermission();
	if (permission !== "granted") return permission === "denied" ? "denied" : "off";
	const info = await ctl.pushInfo();
	if (!info.ok) throw new Error(info.error);
	const { publicKey } = info.data;
	await navigator.serviceWorker.ready;
	let sub = await reg.pushManager.getSubscription();
	if (sub && sub.options.applicationServerKey) {
		// Subscribed for another key (the agent's data dir was reset): start over.
		const current = new Uint8Array(sub.options.applicationServerKey);
		const wanted = keyBytes(publicKey);
		if (current.length !== wanted.length || current.some((b, i) => b !== wanted[i])) {
			await sub.unsubscribe();
			sub = null;
		}
	}
	sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
	const r = await ctl.pushSubscribe(sub.toJSON() as PushSubscriptionJson);
	if (!r.ok) throw new Error(r.error);
	pushChanged();
	return "on";
}

export async function disablePush(ctl: Controller): Promise<PushState> {
	const reg = await navigator.serviceWorker.getRegistration();
	const sub = await reg?.pushManager.getSubscription();
	if (sub) {
		await ctl.pushUnsubscribe(sub.endpoint);
		await sub.unsubscribe();
	}
	pushChanged();
	return pushState();
}

/** A click on a push notification while the app is open asks the page to open that conversation. */
export function usePushOpenListener(onPick: (id: string) => void): void {
	const pick = useRef(onPick);
	pick.current = onPick;
	useEffect(() => {
		if (!("serviceWorker" in navigator)) return;
		const onMessage = (e: MessageEvent) => {
			const data = e.data as { type?: string; conversationId?: string } | undefined;
			if (data?.type === "open" && typeof data.conversationId === "string") pick.current(data.conversationId);
		};
		navigator.serviceWorker.addEventListener("message", onMessage);
		return () => navigator.serviceWorker.removeEventListener("message", onMessage);
	}, []);
}
