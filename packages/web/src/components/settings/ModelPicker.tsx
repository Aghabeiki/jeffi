/** A filterable listbox over the models that can run now, for Settings → Models and a chat's model card. */
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CatalogModel, ChatModelOption, ModelPick } from "@jeffi/shared/protocol";
import { filterCatalog, formatPrice, formatTokens, groupByProvider, matchesWords } from "./models-lib.ts";

export type PickerModel = ChatModelOption & Partial<Pick<CatalogModel, "costInput" | "costOutput">>;

interface Props {
	catalog: PickerModel[];
	/** The marked model; undefined marks the Default row. */
	current?: ModelPick;
	label: string;
	/** Settings only: the price of each model. */
	showPrice?: boolean;
	/** Adds a "Default (name)" row; picking it gives `null`. */
	defaultName?: string;
	onPick: (m: PickerModel | null) => void;
	onClose: () => void;
}

/** ↑/↓ move, Enter picks, Esc closes. */
export function ModelPicker({ catalog, current, label, showPrice, defaultName, onPick, onClose }: Props) {
	const [query, setQuery] = useState("");
	const results = useMemo(() => filterCatalog(catalog, query), [catalog, query]);
	const defaultLabel = defaultName === undefined ? undefined : `Default (${defaultName})`;
	// `null` is the Default row; it filters like any other.
	const rows: (PickerModel | null)[] = [...(defaultLabel !== undefined && matchesWords(defaultLabel, query) ? [null] : []), ...results];
	const isCurrent = (m: PickerModel | null) => (m === null ? current === undefined : m.provider === current?.provider && m.id === current?.modelId);
	const [active, setActive] = useState(() => Math.max(0, rows.findIndex(isCurrent)));
	const listId = useId();
	const listRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => inputRef.current?.focus(), []);
	useEffect(() => setActive((a) => Math.min(a, Math.max(0, rows.length - 1))), [rows.length]);
	useEffect(() => {
		listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const onKey = (e: ReactKeyboardEvent) => {
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActive((a) => Math.min(rows.length - 1, a + 1));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActive((a) => Math.max(0, a - 1));
		} else if (e.key === "Enter") {
			e.preventDefault();
			const m = rows[active];
			if (m !== undefined) onPick(m);
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.nativeEvent.preventDefault();
			onClose();
		}
	};
	const option = (m: PickerModel | null) => {
		const i = rows.indexOf(m);
		return (
			<div
				key={m === null ? "default" : `${m.provider}/${m.id}`}
				id={`${listId}-${i}`}
				data-index={i}
				role="option"
				aria-selected={i === active}
				className={`picker-option ${i === active ? "active" : ""}`}
				title={m?.id}
				onMouseDown={(e) => e.preventDefault()}
				onMouseEnter={() => setActive(i)}
				onClick={() => onPick(m)}
				data-testid={m === null ? "pick-default" : `pick-${m.provider}-${m.id}`}
			>
				<span className="picker-id">
					{isCurrent(m) ? <span className="accent">● </span> : null}
					{m === null ? defaultLabel : m.name}
				</span>
				{m !== null && (
					<span className="picker-meta dim">
						{formatTokens(m.contextWindow)}
						{showPrice && <span className="hide-narrow"> · {formatPrice(m)}</span>}
						{m.reasoning ? " · think" : ""}
					</span>
				)}
			</div>
		);
	};
	return (
		<div className="picker" data-testid="model-picker">
			<input
				ref={inputRef}
				className="picker-input"
				type="text"
				role="combobox"
				aria-expanded="true"
				aria-controls={listId}
				aria-activedescendant={rows[active] !== undefined ? `${listId}-${active}` : undefined}
				aria-label={`Model for ${label}`}
				placeholder={`Filter ${catalog.length} models…`}
				value={query}
				onChange={(e) => {
					setQuery(e.target.value);
					setActive(0);
				}}
				onKeyDown={onKey}
				autoComplete="off"
				spellCheck={false}
			/>
			<div className="picker-list" role="listbox" id={listId} ref={listRef} aria-label="Models">
				{rows.length === 0 && <div className="picker-empty dim">No model matches.</div>}
				{rows[0] === null && option(null)}
				{groupByProvider(results).map((g) => (
					<div key={g.provider} role="group" aria-label={g.label}>
						<div className="picker-group">{g.label}</div>
						{g.models.map(option)}
					</div>
				))}
			</div>
			<div className="picker-foot dim">
				<span>↑↓ move · enter pick · esc close</span>
				<button type="button" className="link-btn" onClick={onClose}>
					Close
				</button>
			</div>
		</div>
	);
}
