/**
 * The full-window view over the app (a screenshot, a picture, a drawing): a modal dialog that takes focus, closes on
 * Escape and on Back, and gives focus back to what opened it. A picture and a drawing add a title bar with Save and Close
 * over a frame that takes the rest of the window.
 */
import "./lightbox.css";
import { type ReactNode, type Ref, useImperativeHandle, useRef } from "react";
import { useBackLayer, useModalKeys } from "../hooks.ts";

export function Lightbox({ label, className, onClose, onBackdrop, children, ref }: { label: string; className: string; onClose: () => void; onBackdrop?: () => void; children: ReactNode; ref?: Ref<HTMLDivElement> }) {
	const boxRef = useRef<HTMLDivElement>(null);
	useImperativeHandle(ref, () => boxRef.current!, []);
	useModalKeys(boxRef, onClose);
	useBackLayer(true, onClose, 75);
	return (
		<div ref={boxRef} className={`lightbox ${className}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} onClick={onBackdrop}>
			{children}
		</div>
	);
}

const VIEW_BUTTON = "btn btn-ghost view-button";

/** The title bar of a full view and of a drawing's card: the name, then the buttons. */
export function ViewHead({ title, children }: { title: string; children: ReactNode }) {
	return (
		<figcaption className="view-head">
			<span className="view-title" title={title}>
				{title}
			</span>
			{children}
		</figcaption>
	);
}

/** `actions` come before Save and Close. With `closeBeside`, a click on the frame around the content closes the view. */
export function FullView({ title, save, actions, closeBeside, onClose, children, ref }: { title: string; save: { url: string; name: string }; actions?: ReactNode; closeBeside?: boolean; onClose: () => void; children: ReactNode; ref?: Ref<HTMLDivElement> }) {
	return (
		<Lightbox ref={ref} label={title} className="view-full" onClose={onClose}>
			<figure className="view-sheet">
				<ViewHead title={title}>
					{actions}
					<a className={VIEW_BUTTON} href={save.url} download={save.name} aria-label={`Save ${title}`}>
						Save
					</a>
					<button type="button" className={VIEW_BUTTON} onClick={onClose}>
						Close
					</button>
				</ViewHead>
				<div className="view-frame" onClick={closeBeside ? (e) => e.target === e.currentTarget && onClose() : undefined}>
					{children}
				</div>
			</figure>
		</Lightbox>
	);
}
