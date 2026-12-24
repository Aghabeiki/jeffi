import type { ConversationSummary, HostInfo, TargetTier } from "@jeffi/shared/protocol";
import { useEffect, useState } from "react";
import glowAnimated from "../assets/glow-animated.svg";
import glowSmall from "../assets/glow-small.svg";
import glow from "../assets/glow.svg";
import { useAppState, useReducedMotion } from "../hooks.ts";
import { hostLabel } from "../lib/tools.ts";

/** Jeffi's mark, Glow: the small drawing up to 32 px; it moves only where asked (login, empty chat). */
export function Mark({ size = 20, animated = false }: { size?: number; animated?: boolean }) {
	const large = animated ? glowAnimated : glow;
	return <img src={size <= 32 ? glowSmall : large} width={size} height={size} alt="" />;
}

const TIER_LABEL: Record<TargetTier, string> = { prod: "PROD", staging: "STG", lab: "LAB", unclassified: "UNCLASSIFIED" };

export function TierBadge({ tier }: { tier: TargetTier }) {
	return (
		<span className={`tier tier-${tier}`} title={tier === "unclassified" ? "approved in chat or not on your list: judged as the strictest tier" : `${tier} tier`}>
			{TIER_LABEL[tier]}
		</span>
	);
}

/** `web-1 PROD` — host name with its tier, coloured so prod is unmistakable. */
export function HostBadge({ name, tier }: { name: string; tier?: TargetTier }) {
	const hosts = useAppState((s) => s.hosts);
	const info = hosts.find((h) => h.name === name);
	return (
		<span className={`host-badge ${tier ? `host-${tier}` : "host-unknown"}`}>
			<span className="host-name" title={info ? name : undefined}>{info ? hostLabel(info) : name}</span>
			{tier && <TierBadge tier={tier} />}
		</span>
	);
}

export function StatusDot({ status, label }: { status: ConversationSummary["status"] | HostInfo["status"]; label?: string }) {
	return <span className={`dot dot-${status}`} role="img" aria-label={label ?? status} title={label ?? status} />;
}

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

/** The animated status glyph. Static under reduced motion. */
export function Spinner({ className }: { className?: string }) {
	const reduced = useReducedMotion();
	const [i, setI] = useState(0);
	useEffect(() => {
		if (reduced) return;
		const t = setInterval(() => setI((n) => (n + 1) % FRAMES.length), 120);
		return () => clearInterval(t);
	}, [reduced]);
	return (
		<span className={`spinner ${className ?? ""}`} aria-hidden="true">
			{reduced ? "✻" : FRAMES[i]}
		</span>
	);
}

export function Kbd({ children }: { children: React.ReactNode }) {
	return <kbd className="kbd">{children}</kbd>;
}

/** The host keys a machine presented: key type and fingerprint, one per line (an owner compares them on the machine's console). */
export function FingerprintList({ keys, testId }: { keys: readonly { keyType: string; fingerprint: string }[]; testId?: string }) {
	return (
		<ul className="fingerprints">
			{keys.map((k) => (
				<li key={k.fingerprint}>
					<span className="key-type">{k.keyType}</span> <code className="fingerprint" data-testid={testId}>{k.fingerprint}</code>
				</li>
			))}
		</ul>
	);
}
