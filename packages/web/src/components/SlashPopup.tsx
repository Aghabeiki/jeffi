/** The composer's slash-command list: the commands matching what is typed, one selected. */
import type { SlashCommand } from "../lib/slash.ts";

export function SlashPopup({ id, matches, selected, onPick, onHover }: { id: string; matches: readonly SlashCommand[]; selected: number; onPick: (index: number) => void; onHover: (index: number) => void }) {
	return (
		<ul className="slash-popup" id={id} role="listbox" aria-label="Commands">
			{matches.map((c, i) => (
				<li
					key={c.name}
					id={`${id}-${c.name}`}
					role="option"
					aria-selected={i === selected}
					className={i === selected ? "sel" : ""}
					onMouseDown={(e) => {
						e.preventDefault();
						onPick(i);
					}}
					onMouseEnter={() => onHover(i)}
				>
					<span className="slash-name">/{c.name}</span>
					{c.args && <span className="slash-args">{c.args}</span>}
					<span className="slash-desc">{c.description}</span>
				</li>
			))}
		</ul>
	);
}
