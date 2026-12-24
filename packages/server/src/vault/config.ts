/** The vault's effective configuration (from the `vault` settings section, src/vault/settings.ts) and `identity: vault:<item>` parsing. */

export interface VaultConfig {
	/** The Bitwarden CLI (`bw`) binary; default `bw` on PATH. */
	bwPath: string;
	/** Bitwarden folders the agent may see and use. Empty: it sees nothing (the owner has not chosen yet); new items go to the first one. */
	folders: string[];
	/** Lock after this long without vault use (default 8 h). */
	idleMs: number;
	/** Lifetime of a privileged SSH key in the server's ssh-agent (`ssh-add -t`), default 60 min. */
	sshTtlMs: number;
	/** bw's app data dir (where `bw login` stored its data); default `<data>/bw`. */
	appDataDir?: string;
}

/** No default folder: the owner chooses which folders the agent may see (Settings → Vault → Policy). */
export const VAULT_DEFAULTS = { folders: [] as string[], idleMinutes: 480, sshTtlMinutes: 60 } as const;

