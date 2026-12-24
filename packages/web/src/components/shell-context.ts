import { createContext, useContext } from "react";

/** Things only the app shell can do (it owns the sidebar/drawer and the dialogs), for components deep in the tree. */
export interface ShellActions {
	/** Open the sidebar (the drawer on a phone), scroll to the element and focus it. */
	reveal(selector: string): void;
	/** Start the guided tour from the first step. */
	startTour(): void;
	/** Open the Get started dialog (checklist + tour). */
	openSetup(): void;
	/**
	 * Show a pending approval card in the chat (one owner of "show this approval"): select its conversation, come back
	 * from a detached window, scroll to the card once it is mounted and focus it. With a conversation only that chat's
	 * approval counts; without one, the open chat's, else the list of all waiting.
	 */
	showApproval(conversationId?: string): void;
	/** The live view registers how it steps out of the way of a shown card (full screen left, the screen hidden); returns the unregister. */
	setLiveCollapse(collapse: () => Promise<void>): () => void;
}

export const ShellContext = createContext<ShellActions | null>(null);

export function useShell(): ShellActions {
	const s = useContext(ShellContext);
	if (!s) throw new Error("no shell");
	return s;
}
