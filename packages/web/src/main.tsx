import "@fontsource-variable/jetbrains-mono";
import "./styles/base.css";
import "./styles/sidebar.css";
import "./styles/chrome.css";
import "./styles/transcript.css";
import "./styles/markdown.css";
import "./styles/tools.css";
import "./styles/approvals.css";
import "./styles/transcript-states.css";
import "./styles/composer.css";
import "./styles/dialogs.css";
import "./styles/auth.css";
import "./styles/animation.css";
import "./styles/narrow.css";
import "./styles/settings.css";
import "./styles/workspace.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./components/App.tsx";
import { initTheme } from "./lib/theme.ts";
import type { SocketFactory } from "./state/client.ts";
import { ticketSocketFactory } from "./state/ws-connect.ts";
import { appWsUrl, basePrefix } from "./lib/base-url.ts";

initTheme();

/**
 * The socket sends the session cookie itself (same origin) and a one-time ticket in its subprotocols, for proxies that
 * drop the cookie on the WebSocket (state/ws-connect.ts); the server checks either, and the Origin.
 */
function wsFactory(): SocketFactory {
	return ticketSocketFactory({ url: appWsUrl("/ws", location) });
}

async function boot(): Promise<void> {
	const params = new URLSearchParams(location.search);
	const useMock = (import.meta.env.DEV || import.meta.env.VITE_MOCK === "1") && (params.has("mock") || import.meta.env.VITE_MOCK === "1");

	let mockFactory: SocketFactory | null = null;
	if (useMock) {
		const { MockServer, parseMockOptions } = await import("./mock/server.ts");
		const server = new MockServer(parseMockOptions(location.search));
		mockFactory = () => server.connect();
	}

	const root = createRoot(document.getElementById("root")!);
	root.render(
		<StrictMode>
			<App
				mock={mockFactory !== null}
				initialConversation={params.get("conv") ?? null}
				createSocket={() => mockFactory ?? wsFactory()}
			/>
		</StrictMode>,
	);

	if ("serviceWorker" in navigator && import.meta.env.PROD && basePrefix() === "") {
		navigator.serviceWorker.register("/sw.js").catch(() => {});
	}
}

void boot();
