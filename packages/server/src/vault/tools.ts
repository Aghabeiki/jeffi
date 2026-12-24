/**
 * Model-facing vault tools. None of them ever returns a secret value: `vault_list` gives item and field NAMES,
 * `vault_ssh_new` only the public key, `vault_add` only the new item's id, and `vault_run` only the command's output
 * with every injected value masked as `***`. Approval, unlock waits and identity choice happen in the durable gate
 * (src/vault/gate.ts) before `execute` runs; values are read from bw only inside `execute`, never memoized.
 */
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, map, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { HostManager } from "../hosts/manager.ts";
import { credentialParam, identityOf } from "../tools/index.ts";
import { VaultError } from "./bw.ts";
import { generatePassword, generateSshKey, ITEM_TYPE } from "./items.ts";
import { MIN_MASK_LENGTH } from "./mask.ts";
import type { VaultService } from "./service.ts";

const NEVER_SEE =
	"You never receive secret values from the vault. If the vault is locked the call waits until the owner unlocks it in the UI. Storing, generating or using a secret needs the owner's approval every time.";
const RUN_TIMEOUT_S = 120;
/** The longest delay setTimeout accepts (32-bit signed); a larger one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

function timeoutMs(seconds: number | undefined): number {
	const ms = (seconds ?? RUN_TIMEOUT_S) * 1000;
	return Number.isFinite(ms) ? Math.min(Math.max(ms, 1), MAX_TIMER_MS) : MAX_TIMER_MS;
}

/** sudo reads the password from stdin, then a wrapper shell closes stdin so the command can never see it. */
const sudoArgv = (command: string): string[] => ["sudo", "-k", "-S", "-p", "", "--", "sh", "-c", 'exec </dev/null; exec bash -c "$1"', "_", command];
const MAX_OUTPUT = 64 * 1024;
const MAX_RAW = 4 * 1024 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const STDIN_VAR = "__JEFFI_VAULT_STDIN";

const text = (t: string) => ({ output: [{ type: "text" as const, text: t }] });

function vaultMessage(error: unknown): string {
	if (error instanceof VaultError) return `vault: ${error.message}`;
	return "vault: the operation failed";
}

export function createVaultTools(vault: VaultService, hosts: HostManager): ToolRegistration[] {
	const vaultList = defineTool({
		name: "vault_list",
		deferred: true,
		description: `List the items the owner made available to you in the Bitwarden vault (only the configured folders): name, id, kind and the NAMES of their fields, never values. Use these names with vault_run. ${NEVER_SEE}`,
		parameters: obj({}),
		replay: "safe",
		async execute() {
			try {
				const items = await vault.list();
				if (items.length === 0) return text(`(no items in the vault folders: ${vault.config.folders.join(", ")})`);
				const lines = items.map(
					(i) => `${i.name}  (${i.id})  [${i.folder}] ${i.kind}${i.fields.length ? `  fields: ${i.fields.join(", ")}` : ""}${i.fingerprint ? `  key: ${i.fingerprint}` : ""}`,
				);
				return text(lines.join("\n"));
			} catch (error) {
				return { ...text(vaultMessage(error)), isError: true };
			}
		},
	});

	const vaultSshNew = defineTool({
		name: "vault_ssh_new",
		deferred: true,
		description: `Generate a new ed25519 SSH key pair, store it in the owner's vault (first configured folder) and return ONLY its public key and fingerprint. Install the public key on a host yourself (e.g. append it to ~/.ssh/authorized_keys with an approved write); the owner can then set \`identity: vault:<name>\` for that host. ${NEVER_SEE}`,
		parameters: obj({
			name: str({ description: "Name of the new vault item, e.g. `deploy@web-1`" }),
			comment: opt(str({ description: "Key comment (default: the name)" })),
		}),
		replay: "unsafe",
		async execute(args) {
			try {
				const key = await generateSshKey(args.comment ?? args.name);
				const ref = await vault.create({
					type: ITEM_TYPE.sshKey,
					name: args.name,
					notes: null,
					favorite: false,
					reprompt: 0,
					sshKey: { privateKey: key.privateKey, publicKey: key.publicKey, keyFingerprint: key.fingerprint },
				});
				key.privateKey = "";
				return { ...text(`Created vault item "${ref.name}" (${ref.id}).\nfingerprint: ${key.fingerprint}\npublic key:\n${key.publicKey}`), details: { item: ref.name } };
			} catch (error) {
				return { ...text(vaultMessage(error)), isError: true };
			}
		},
	});

	const vaultAdd = defineTool({
		name: "vault_add",
		deferred: true,
		description: `Store a new item in the owner's vault (first configured folder). With username/password/uri it becomes a login, otherwise a secure note (\`notes\` is its body); other fields become hidden custom fields. Prefer \`generate\` (field names whose value the vault generates: a random 24-character password you never see) over passing secret values yourself. Returns only the new item's id. ${NEVER_SEE}`,
		parameters: obj({
			name: str({ description: "Item name" }),
			fields: opt(map(str(), { description: "Field values, e.g. {username, uri, notes, <custom>}. Values you pass here are hidden from the owner's UI and the audit log." })),
			generate: opt(arr(str(), { description: "Field names to fill with a generated random password, e.g. [\"password\"]" })),
		}),
		replay: "unsafe",
		async execute(args) {
			try {
				const f: Record<string, string> = { ...(args.fields ?? {}) };
				for (const name of args.generate ?? []) f[name] = generatePassword();
				vault.mask.add(Object.values(f));
				const { username, password, uri, url, totp, notes, ...rest } = f;
				const custom = Object.entries(rest).map(([name, value]) => ({ name, value, type: 1 }));
				const isLogin = username !== undefined || password !== undefined || uri !== undefined || url !== undefined;
				const item = isLogin
					? {
							type: ITEM_TYPE.login,
							name: args.name,
							notes: notes ?? null,
							favorite: false,
							reprompt: 0,
							fields: custom,
							login: { username: username ?? null, password: password ?? null, totp: totp ?? null, uris: (uri ?? url) ? [{ match: null, uri: uri ?? url }] : [] },
						}
					: { type: ITEM_TYPE.secureNote, name: args.name, notes: notes ?? null, favorite: false, reprompt: 0, fields: custom, secureNote: { type: 0 } };
				const ref = await vault.create(item);
				return { ...text(`Added vault item "${ref.name}" (${ref.id}) with fields: ${Object.keys(f).join(", ") || "none"}.`), details: { item: ref.name } };
			} catch (error) {
				return { ...text(vaultMessage(error)), isError: true };
			}
		},
	});

	const vaultRun = defineTool({
		name: "vault_run",
		deferred: true,
		description: `Run a bash command on an inventory host with vault secrets injected as environment variables (\`env\`: {NAME: {item, field}}) and/or on stdin (\`stdin\`: {item, field}), for example a token for an API call or a database password. The values never appear in the command line, your context, the transcript or the UI: they are passed in the remote process environment, and every occurrence in the output is replaced by ***. Reference them as "$NAME" in the command; never echo them or write them to files. Field names come from vault_list (password, username, notes, private_key, totp is not supported, or a custom field). The owner sees the command, your purpose and the variable list and must approve every call. Output is returned at the end (not streamed), last ${MAX_OUTPUT / 1024} KB. Default timeout ${RUN_TIMEOUT_S}s. ${NEVER_SEE}`,
		parameters: obj({
			host: str({ description: "Where to run: a name from the owner's list, an inventory device name, or user@address[:port] Jeffi already knows (vault_run/vault_sudo never make the first contact)" }),
			credential: credentialParam(),
			command: str({ description: "Bash command; reference secrets as \"$NAME\"" }),
			purpose: str({ description: "One plain sentence for the owner: what this does and why" }),
			env: opt(map(obj({ item: str({ description: "Vault item name or id" }), field: str({ description: "Field name" }) }))),
			stdin: opt(obj({ item: str(), field: str() })),
			timeout: opt(num({ description: `Timeout in seconds (default ${RUN_TIMEOUT_S})` })),
		}),
		replay: "unsafe",
		async execute(args, api, context: Context) {
			const env: Record<string, string> = {};
			const short: string[] = [];
			try {
				for (const [name, spec] of Object.entries(args.env ?? {})) {
					if (!ENV_NAME.test(name) || name === STDIN_VAR) throw new VaultError("bad_request", `"${name}" is not a usable environment variable name`);
					const value = await vault.readField(spec.item, spec.field);
					env[name] = value;
					if (value.length < MIN_MASK_LENGTH) short.push(name);
				}
				if (args.stdin !== undefined) {
					const value = await vault.readField(args.stdin.item, args.stdin.field);
					env[STDIN_VAR] = value;
					if (value.length < MIN_MASK_LENGTH) short.push("stdin");
				}
			} catch (error) {
				return { ...text(vaultMessage(error)), isError: true };
			}
			// stdin: the value goes from the environment through the shell builtin printf; it is never an argument of any process.
			const command =
				args.stdin === undefined
					? args.command
					: `printf '%s' "$${STDIN_VAR}" | { unset ${STDIN_VAR}; ${args.command}\n}`;
			const identity = await identityOf(api, context);
			const host = args.host;
			const hostEnv = await hosts.env(host, identity);
			let raw = "";
			const started = Date.now();
			let result: Awaited<ReturnType<typeof hostEnv.exec>>;
			try {
				// No api.output(): live progress is stored before any redaction could run, so nothing streams.
				result = await hostEnv.exec(command, {
					env,
					timeout: args.timeout ?? RUN_TIMEOUT_S,
					onOutput: (chunk) => {
						raw += chunk;
						if (raw.length > MAX_RAW) raw = raw.slice(raw.length - MAX_RAW / 2);
					},
				}, context);
				hosts.reportOk(host);
			} catch (error) {
				hosts.reportError(host, error);
				throw error;
			} finally {
				for (const key of Object.keys(env)) env[key] = "";
			}
			let output = vault.mask.apply(raw);
			const truncated = output.length > MAX_OUTPUT;
			if (truncated) output = output.slice(output.length - MAX_OUTPUT);
			const secs = ((Date.now() - started) / 1000).toFixed(1);
			const notes = [
				`vault_run on ${args.host} (${identity === "privileged" ? "privileged identity" : "observer identity"}), ${secs}s`,
				result.ok ? `exit ${result.value.exitCode}` : `failed: ${result.error.message}`,
				`variables: ${[...Object.keys(env).filter((k) => k !== STDIN_VAR), ...(args.stdin ? ["stdin"] : [])].join(", ") || "none"}`,
				short.length ? `NOT masked (shorter than ${MIN_MASK_LENGTH} characters): ${short.join(", ")}` : "",
				truncated ? `output cut to the last ${MAX_OUTPUT / 1024} KB` : "",
			].filter(Boolean);
			const exitCode = result.ok ? result.value.exitCode : undefined;
			return {
				output: [{ type: "text", text: `${notes.join("; ")}\n${output}` }],
				isError: !result.ok || exitCode !== 0,
				details: { host: args.host, identity, ...(exitCode === undefined ? {} : { exitCode }) },
			};
		},
	});

	const vaultSudo = defineTool({
		name: "vault_sudo",
		deferred: true,
		description: `Run a command with sudo on an inventory host, the sudo password taken from a vault item (\`password\`: {item, field}, field default "password"). Jeffi starts \`sudo -k -S -p '' -- sh -c 'exec </dev/null; exec bash -c "$1"' _ <command>\` with plain pipes and writes the password to sudo's stdin; the command itself gets no stdin, so it can never read the password: it is never in a command line, an environment variable, a log, your context or the UI, and every occurrence in the output is replaced by ***. The command itself is judged like any bash command, and the owner approves every call (seeing the command, your purpose and the item). Do not use it for passwords the owner keeps to themselves: ask the owner instead. Output is returned at the end, last ${MAX_OUTPUT / 1024} KB. Default timeout ${RUN_TIMEOUT_S}s. ${NEVER_SEE}`,
		parameters: obj({
			host: str({ description: "Where to run: a name from the owner's list, an inventory device name, or user@address[:port] Jeffi already knows (vault_run/vault_sudo never make the first contact)" }),
			credential: credentialParam(),
			command: str({ description: "The command to run as root (through bash -c); never put a password in it" }),
			purpose: str({ description: "One plain sentence for the owner: what this does and why" }),
			password: obj({ item: str({ description: "Vault item name or id holding the sudo password" }), field: opt(str({ description: "Field name (default password)" })) }),
			timeout: opt(num({ description: `Timeout in seconds (default ${RUN_TIMEOUT_S})` })),
		}),
		replay: "unsafe",
		async execute(args, api, context: Context) {
			let password: string;
			try {
				password = await vault.readField(args.password.item, args.password.field ?? "password");
			} catch (error) {
				return { ...text(vaultMessage(error)), isError: true };
			}
			if (password.length < MIN_MASK_LENGTH || /[\r\n]/.test(password)) {
				password = "";
				return { ...text(`vault_sudo: the password in ${args.password.item} is shorter than ${MIN_MASK_LENGTH} characters or has a line break, so it could not be masked or fed to sudo safely; nothing was run. Tell the owner.`), isError: true };
			}
			const identity = await identityOf(api, context);
			const host = args.host;
			let raw = "";
			const started = Date.now();
			let exitCode: number | undefined;
			let failure: string | undefined;
			try {
				const child = await hosts.process(host, identity, sudoArgv(args.command), (chunk) => {
					raw += chunk;
					if (raw.length > MAX_RAW) raw = raw.slice(raw.length - MAX_RAW / 2);
				});
				// The only place the password goes: sudo's stdin. -k forces the prompt (no cached timestamp) and the wrapper shell
				// drops stdin before the command runs, so a NOPASSWD rule cannot leave the unread password to the command.
				child.write(`${password}\n`);
				child.closeStdin();
				const timer = setTimeout(() => child.close(), timeoutMs(args.timeout));
				const abort = () => child.close();
				context.abortSignal?.addEventListener("abort", abort, { once: true });
				try {
					exitCode = await child.exited;
				} catch (error) {
					failure = (error as Error).message;
				} finally {
					clearTimeout(timer);
					context.abortSignal?.removeEventListener("abort", abort);
				}
				hosts.reportOk(host);
			} catch (error) {
				hosts.reportError(host, error);
				throw error;
			} finally {
				password = "";
			}
			let output = vault.mask.apply(raw);
			const truncated = output.length > MAX_OUTPUT;
			if (truncated) output = output.slice(output.length - MAX_OUTPUT);
			const notes = [
				`vault_sudo on ${args.host} (${identity === "privileged" ? "privileged identity" : "observer identity"}), ${((Date.now() - started) / 1000).toFixed(1)}s`,
				exitCode === undefined ? `failed: ${failure ?? "no exit code"}` : `exit ${exitCode}`,
				`sudo password from ${args.password.item}.${args.password.field ?? "password"} (stdin)`,
				truncated ? `output cut to the last ${MAX_OUTPUT / 1024} KB` : "",
			].filter(Boolean);
			return {
				output: [{ type: "text", text: `${notes.join("; ")}\n${output}` }],
				isError: exitCode !== 0,
				details: { host: args.host, identity, ...(exitCode === undefined ? {} : { exitCode }) },
			};
		},
	});

	return [vaultList, vaultSshNew, vaultAdd, vaultRun, vaultSudo] as unknown as ToolRegistration[];
}
