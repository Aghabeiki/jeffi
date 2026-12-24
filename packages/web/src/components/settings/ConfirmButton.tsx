/**
 * A destructive action that asks once, inline: the button turns into "<question> [Yes, <verb>] [Cancel]". `window.confirm`
 * is not an option (the Home Assistant app's WebView drops it). Escape cancels; focus moves to Cancel so a stray Enter is safe.
 */
import { type ButtonHTMLAttributes, type ReactNode, useEffect, useRef, useState } from "react";

export function ConfirmButton({ children, question, verb, onConfirm, disabled, className = "btn btn-small btn-deny", triggerClassName = className, cancelLabel = "Cancel", testId, triggerProps }: { children: ReactNode; question: ReactNode; verb: string; onConfirm: () => void; disabled?: boolean; className?: string; triggerClassName?: string; cancelLabel?: string; testId: string; triggerProps?: ButtonHTMLAttributes<HTMLButtonElement> }) {
	const [asking, setAsking] = useState(false);
	const cancel = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (asking) cancel.current?.focus();
	}, [asking]);
	useEffect(() => {
		if (disabled) setAsking(false);
	}, [disabled]);
	if (!asking) {
		return (
			<button {...triggerProps} type="button" className={triggerClassName} disabled={disabled} onClick={() => setAsking(true)} data-testid={testId}>
				{children}
			</button>
		);
	}
	return (
		<span
			className="confirm-inline"
			role="group"
			aria-label={typeof question === "string" ? question : "Confirm"}
			data-testid={`${testId}-ask`}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.stopPropagation();
					setAsking(false);
				}
			}}
		>
			<span className="confirm-question">{question}</span>
			<button
				type="button"
				className={className}
				onClick={() => {
					setAsking(false);
					onConfirm();
				}}
				data-testid={`${testId}-confirm`}
			>
				{verb}
			</button>
			<button type="button" className="btn btn-small btn-ghost" ref={cancel} onClick={() => setAsking(false)} data-testid={`${testId}-cancel`}>
				{cancelLabel}
			</button>
		</span>
	);
}
