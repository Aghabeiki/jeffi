import type { CmdCtx, Handler } from "./spec.ts";
import { F, HELP, HINT, findSub, hasExact, isListed, optValue } from "./spec.ts";
import { READ_VERBS } from "./tables.ts";

export const terraform: Handler = (c) => {
	const found = findSub(c.lits, 0, { valued: "-chdir", flags: "-help -version -v --help --version" });
	if (found.problem) return found.problem;
	const sub = found.sub;
	const args = c.lits.slice(found.i + 1);
	const label = `${c.name} ${sub ?? ""}`.trim();
	if (sub !== null && isListed(READ_VERBS.terraform, [sub, ...args.filter((v) => v === null || !v.startsWith("-"))])) return F("read", `cmd.terraform.${sub}`, `\`${label}\` only reads state or config.`);
	switch (sub) {
		case null:
			return c.lits.every((v) => v !== null && HELP.test(v.replace(/^-/, "--"))) || c.lits.every((v) => v === "-version" || v === "-help") ? F("read", "cmd.terraform.version", `\`${label}\` prints help or version.`) : F("unknown", "cmd.terraform", `\`${label}\` is incomplete.`, HINT.unknown);
		// These run provider plugins and `external` programs, or print secret values.
		case "plan": case "output": case "show": case "graph":
			return F("unknown", `cmd.terraform.${sub}`, `\`${label}\` can run programs or print secret values.`, "Use `validate` or `state list`, or ask the owner.");
		case "providers": case "metadata":
			return F(args.includes("schema") ? "unknown" : "write", `cmd.terraform.${sub}`, `\`${label}\` can write the lock file or is not a form the guard knows.`);
		case "fmt":
			return hasExact(args, "-check") && !args.includes("-write=true") ? F("read", "cmd.terraform.fmt-check", `\`${label} -check\` only reports formatting.`) : F("write", "cmd.terraform.fmt", `\`${label}\` rewrites files.`);
		case "apply":
		case "destroy":
			return F("destructive", `cmd.terraform.${sub}`, `\`${label}\` changes or destroys real infrastructure.`, "Run `plan` first, show it, and let the owner apply.");
		case "test":
			return F("destructive", "cmd.terraform.test", `\`${label}\` creates and destroys real infrastructure.`, "Run `plan` instead.");
		case "state": {
			const s = args.find((v) => v === null || !v.startsWith("-"));
			if (s === "rm") return F("destructive", "cmd.terraform.state.rm", "`terraform state rm` makes Terraform forget real resources.", HINT.destructive);
			if (s === "pull") return F("unknown", "cmd.terraform.state.pull", "`state pull` prints the whole state, secrets included.", "Use `state list`.");
			return F("write", `cmd.terraform.state.${s ?? "unknown"}`, `\`${label} ${s ?? ""}\` changes Terraform state.`);
		}
		case "workspace": {
			const s = args.find((v) => v === null || !v.startsWith("-"));
			if (s === "delete") return F("destructive", "cmd.terraform.workspace.delete", "Deleting a workspace drops its state.", HINT.destructive);
			return F("write", "cmd.terraform.workspace", `\`${label} ${s ?? ""}\` changes the workspace.`);
		}
		case "init": case "get": case "import": case "refresh": case "taint": case "untaint": case "force-unlock": case "login": case "logout":
			return F("write", `cmd.terraform.${sub}`, `\`${label}\` changes local or remote Terraform state.`);
		default:
			return F("unknown", `cmd.terraform.${sub}`, `\`${label}\` is not a subcommand the guard knows.`, HINT.unknown);
	}
};

/** A word with a template in it can run a program on this side, even where the call only lists. */
const template = (c: CmdCtx) => (c.lits.some((v) => v !== null && !/^[\w.,:;=*!&@/[\]-]*$/.test(v)) ? F("unknown", `cmd.${c.name}.template`, `A word of this \`${c.name}\` command may hold a template or an expression.`, "Use plain names and patterns.") : null);
export const ansiblePlaybook: Handler = (c) => {
	const unclear = template(c);
	if (unclear) return unclear;
	// Not `--check`: a task marked `check_mode: false` still runs.
	if (hasExact(c.lits, "--syntax-check", "--list-hosts", "--list-tasks", "--list-tags")) return F("read", "cmd.ansible-playbook.list", "A list or syntax mode of `ansible-playbook` changes nothing.");
	return F("destructive", "cmd.ansible-playbook", "`ansible-playbook` runs a playbook across a host pattern: wide blast radius.", "Look first with `ansible-playbook --list-tasks <playbook>`.");
};
export const ansible: Handler = (c) => {
	const unclear = template(c);
	if (unclear) return unclear;
	const mod = optValue(c.lits, "-m", "--module-name");
	if (hasExact(c.lits, "--list-hosts")) return F("read", "cmd.ansible.list-hosts", "`ansible --list-hosts` only lists hosts.");
	// Arguments can hold a template that runs a program on this side; only a plain `filter=` passes.
	const plain = c.lits.every((v, i) => !/^(?:-a|--args)$/.test(c.lits[i - 1] ?? "") || /^filter=[\w*]+$/.test(v ?? "")) && !c.lits.some((v) => /^(?:-a.|--args=)/.test(v ?? ""));
	if ((mod === "ping" || mod === "setup" || mod === "gather_facts") && plain) return F("read", `cmd.ansible.${mod}`, `The ansible \`${mod}\` module only reads facts.`);
	return F("destructive", "cmd.ansible", `\`ansible -m ${mod ?? "command"}\` runs a module across a host pattern: wide blast radius.`, "Look first with `ansible --list-hosts <pattern>`.");
};

