import type { Handler, Spec } from "./spec.ts";
import { F, HELP, HINT, findSub, hasExact, hasFlag, optValue } from "./spec.ts";

export const terraform: Handler = (c) => {
	const found = findSub(c.lits, 0, { valued: "-chdir", flags: "-help -version -v --help --version" });
	if (found.problem) return found.problem;
	const sub = found.sub;
	const args = c.lits.slice(found.i + 1);
	const label = `${c.name} ${sub ?? ""}`.trim();
	switch (sub) {
		case null:
			return c.lits.every((v) => v !== null && HELP.test(v.replace(/^-/, "--"))) || c.lits.every((v) => v === "-version" || v === "-help") ? F("read", "cmd.terraform.version", `\`${label}\` prints help or version.`) : F("unknown", "cmd.terraform", `\`${label}\` is incomplete.`, HINT.unknown);
		case "plan":
			return hasFlag(args, "-out") ? F("write", "cmd.terraform.plan-out", `\`${label} -out\` writes a plan file (it changes no infrastructure).`) : F("read", "cmd.terraform.plan", `\`${label}\` computes changes without applying them.`);
		case "show": case "output": case "validate": case "version": case "providers": case "graph": case "metadata":
			return F("read", `cmd.terraform.${sub}`, `\`${label}\` only reads state or config.`);
		case "fmt":
			return hasExact(args, "-check", "-diff") && !args.includes("-write=true") ? F("read", "cmd.terraform.fmt-check", `\`${label} -check\` only reports formatting.`) : F("write", "cmd.terraform.fmt", `\`${label}\` rewrites files.`);
		case "apply":
		case "destroy":
			return F("destructive", `cmd.terraform.${sub}`, `\`${label}\` changes or destroys real infrastructure.`, "Run `plan` first, show it, and let the owner apply.");
		case "test":
			return F("destructive", "cmd.terraform.test", `\`${label}\` creates and destroys real infrastructure.`, "Run `plan` instead.");
		case "state": {
			const s = args.find((v) => v === null || !v.startsWith("-"));
			if (s === "list" || s === "show" || s === "pull") return F("read", `cmd.terraform.state.${s}`, `\`${label} ${s}\` only reads state.`);
			if (s === "rm") return F("destructive", "cmd.terraform.state.rm", "`terraform state rm` makes Terraform forget real resources.", HINT.destructive);
			return F("write", `cmd.terraform.state.${s ?? "unknown"}`, `\`${label} ${s ?? ""}\` changes Terraform state.`);
		}
		case "workspace": {
			const s = args.find((v) => v === null || !v.startsWith("-"));
			if (s === "list" || s === "show") return F("read", `cmd.terraform.workspace.${s}`, `\`${label} ${s}\` only lists workspaces.`);
			if (s === "delete") return F("destructive", "cmd.terraform.workspace.delete", "Deleting a workspace drops its state.", HINT.destructive);
			return F("write", "cmd.terraform.workspace", `\`${label} ${s ?? ""}\` changes the workspace.`);
		}
		case "init": case "get": case "import": case "refresh": case "taint": case "untaint": case "force-unlock": case "login": case "logout":
			return F("write", `cmd.terraform.${sub}`, `\`${label}\` changes local or remote Terraform state.`);
		default:
			return F("unknown", `cmd.terraform.${sub}`, `\`${label}\` is not a subcommand the guard knows.`, HINT.unknown);
	}
};

export const pulumiSpec: Spec = {
	globals: { valued: "-C --cwd -s --stack --color -v --verbose", flags: "--non-interactive --emoji --logtostderr -h --help" },
	read: "preview whoami version about logs",
	write: "login logout import refresh cancel watch",
	destructive: "up update destroy",
	subs: {
		stack: { read: "ls output history export graph tag", write: "init select import rename change-secrets-provider", destructive: "rm" },
		config: { read: "get", write: "set set-all rm refresh cp" },
	},
};

export const ansiblePlaybook: Handler = (c) => {
	if (hasExact(c.lits, "--check", "-C", "--syntax-check", "--list-hosts", "--list-tasks", "--list-tags")) return F("read", "cmd.ansible-playbook.check", "`ansible-playbook --check` (or a list/syntax mode) changes nothing.");
	return F("destructive", "cmd.ansible-playbook", "`ansible-playbook` runs a playbook across a host pattern: wide blast radius.", "Run it with --check --diff first and show the result.");
};
export const ansible: Handler = (c) => {
	const mod = optValue(c.lits, "-m", "--module-name");
	if (hasExact(c.lits, "--list-hosts")) return F("read", "cmd.ansible.list-hosts", "`ansible --list-hosts` only lists hosts.");
	if (mod === "ping" || mod === "setup" || mod === "gather_facts") return F("read", `cmd.ansible.${mod}`, `The ansible \`${mod}\` module only reads facts.`);
	if (hasExact(c.lits, "--check", "-C")) return F("read", "cmd.ansible.check", "`ansible --check` changes nothing.");
	return F("destructive", "cmd.ansible", `\`ansible -m ${mod ?? "command"}\` runs a module across a host pattern: wide blast radius.`, "Target one host and use --check first.");
};

