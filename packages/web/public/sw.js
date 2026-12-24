// Service worker: makes the app installable and shows Web Push notifications.
// Network only, no caching (the transcript is live state; a stale shell is worse than none).
// A push carries a title, a short summary and where to go: never secrets or command output (the agent redacts).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

self.addEventListener("push", (event) => {
	let data = {};
	try {
		data = event.data ? event.data.json() : {};
	} catch {
		data = { title: "jeffi", body: event.data ? event.data.text() : "" };
	}
	const title = typeof data.title === "string" && data.title ? data.title : "jeffi";
	const options = {
		body: typeof data.body === "string" ? data.body : "",
		// One notification per category: a newer one replaces it (and re-alerts).
		tag: typeof data.tag === "string" ? data.tag : "jeffi",
		renotify: true,
		requireInteraction: data.category === "approval",
		icon: "/icons/icon-192.png",
		badge: "/icons/icon-192.png",
		data: { url: typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/" },
	};
	event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const url = new URL(event.notification.data?.url || "/", self.location.origin);
	const conversationId = url.searchParams.get("conv");
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
			if (open) {
				await open.focus();
				if (conversationId) open.postMessage({ type: "open", conversationId });
				return;
			}
			await self.clients.openWindow(url.href);
		})(),
	);
});
