/** A drawing's box, in the main bundle: the card (Drawing.tsx) and its stand-in while its code loads share it. */
import type { DrawingBox } from "@jeffi/shared/drawing-size";

/** An SVG's picture gets a margin; an HTML drawing has its own inside the frame. */
export const boxPad = (box: DrawingBox) => ("ratio" in box ? "drawing-pad" : "");

export function DrawingSize({ box, children }: { box: DrawingBox; children?: React.ReactNode }) {
	return "ratio" in box ? (
		<div className="drawing-size drawing-size-ratio" style={{ aspectRatio: box.ratio }}>
			{children}
		</div>
	) : (
		<div className="drawing-size" style={{ height: box.height }}>
			{children}
		</div>
	);
}

export function DrawingWait({ box }: { box: DrawingBox }) {
	return (
		<div className={`drawing-wait ${boxPad(box)}`}>
			<DrawingSize box={box} />
		</div>
	);
}
