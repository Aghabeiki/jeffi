import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions } from "../parse/argv.ts";
import { type Finding } from "../paths.ts";
import type { CmdCtx, Globals, Result, Spec } from "./spec.ts";
import { F, HINT, hasExact, hasFlag, optValue } from "./spec.ts";

const DOCKER_GLOBALS: Globals = {
	valued: "--config -c --context -H --host -l --log-level --tlscacert --tlscert --tlskey --url --connection --identity --root --runroot --storage-driver --storage-opt --cgroup-manager --events-backend --runtime --tmpdir --namespace -n --address -a",
	flags: "-D --debug --tls --tlsverify -v --version -h --help --remote -r --syslog",
};
const DOCKER_EXEC_OPTIONS = optionTable({
	short: "dit", long: "detach interactive tty privileged help",
	valued: ["e env", "env-file", "u user", "w workdir", "detach-keys", "preserve-fds"],
});

const containerExec = (kind: "docker" | "kubectl") => (c: CmdCtx, rest: number, label: string): Result => {
	if (kind === "kubectl") {
		const sep = c.lits.indexOf("--", rest);
		if (sep < 0) return F("unknown", "cmd.kubectl.exec", "`kubectl exec` without `--` does not show the command exactly.", "Use `kubectl exec <pod> -- <command>`.");
		const cmd = c.words.slice(sep + 1);
		if (!cmd.length) return F("unknown", "bash.missing-command", "`kubectl exec` has no command.", "Name the command after --.");
		c.inner(cmd, { stdin: hasFlag(c.lits.slice(rest, sep), "-i", "--stdin") ? c.stdin : { kind: "tty" } });
		return F("read", "cmd.kubectl.exec", "`kubectl exec` runs the command after -- in a pod; that command is classified separately.");
	}
	const parsed = parseOptions(c.words.slice(rest), DOCKER_EXEC_OPTIONS, { leading: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the \`${label}\` options at \`${wordText(parsed.word)}\`.`, "Use standard exec options.");
	const [container, ...cmd] = parsed.operands;
	if (!container || !cmd.length) return F("unknown", "bash.missing-command", `\`${label}\` has no command.`, "Name the container and the command.");
	if (literalArg(container) === null) return F("dynamic", "bash.dynamic-target", `The container \`${wordText(container)}\` is not named exactly.`, "Name the container literally.");
	c.inner(cmd, { stdin: parsed.flags.has("interactive") ? c.stdin : { kind: "tty" } });
	return parsed.flags.has("privileged")
		? F("write", "cmd.docker.exec-privileged", "`docker exec --privileged` gives the command full host capabilities.", HINT.destructive)
		: F("read", "cmd.docker.exec", "`docker exec` runs a command in a container; that command is classified separately.");
};

const containerRun = (c: CmdCtx, rest: number, label: string): Result => {
	const args = c.lits.slice(rest);
	const out: Finding[] = [F("write", "cmd.docker.run", `\`${label}\` creates and starts a container.`)];
	const mounts = args.flatMap((v, i) => (v && /^(?:-v|--volume|--mount)$/.test(v) ? [args[i + 1] ?? ""] : v && /^(?:--volume|--mount|-v)=?(.+)$/.test(v) ? [v.replace(/^(?:--volume=|--mount=|-v=?)/, "")] : []));
	const hostRoot = mounts.some((m) => /(?:^|[,=])(?:\/|\/etc|\/root|\/var\/run\/docker\.sock|\/run\/docker\.sock|\/proc|\/sys|\/dev|\/boot)(?::|,|$)/.test(m ?? ""));
	if (hasExact(args, "--privileged", "--pid=host", "--userns=host", "--cap-add=ALL", "--cap-add=SYS_ADMIN") || hasExact(args, "--pid") && optValue(args, "--pid") === "host" || hostRoot) {
		out.push(F("destructive", "cmd.docker.run-host-access", `\`${label}\` gives the container root-level access to the host (privileged, host PID, or a host system mount).`, "Run without --privileged and mount only the exact directory needed."));
	}
	return out;
};

export const composeSpec: Spec = {
	globals: { valued: "-f --file -p --project-name --profile --env-file --project-directory --ansi --progress --parallel", flags: "--compatibility --dry-run --all-resources -h --help -v --version" },
	read: "ps logs config ls images top version port events convert stats alpha",
	write: "up start stop restart pull build create kill pause unpause push cp scale watch wait attach",
	destructive: "rm",
	dryRun: "--dry-run",
	custom: {
		down: (c, rest, label) => (hasFlag(c.lits.slice(rest), "-v", "--volumes", "--rmi")
			? F("destructive", "cmd.compose.down-volumes", `\`${label}\` also deletes volumes or images.`, "Run `down` without -v/--rmi, or back up the volumes first.")
			: F("write", "cmd.compose.down", `\`${label}\` stops and removes the project's containers and networks (volumes are kept).`)),
		exec: (c, rest, label) => {
			const parsed = parseOptions(c.words.slice(rest), DOCKER_EXEC_OPTIONS.concat(optionTable({ short: "T", long: "no-TTY dry-run", valued: ["index"] })), { leading: true, singleValues: true });
			if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the \`${label}\` options.`, "Use standard exec options.");
			const [svc, ...cmd] = parsed.operands;
			if (!svc || !cmd.length) return F("unknown", "bash.missing-command", `\`${label}\` has no command.`, "Name the service and the command.");
			c.inner(cmd, { stdin: { kind: "tty" } });
			return F("read", "cmd.compose.exec", "`compose exec` runs a command in a service container; that command is classified separately.");
		},
		run: (c, rest, label) => F("write", "cmd.compose.run", `\`${label}\` starts a one-off container.`),
	},
};
export const dockerSpec: Spec = {
	globals: DOCKER_GLOBALS,
	read: "ps images inspect logs stats top version info events port diff history search wait",
	write: "start stop restart kill pause unpause create pull push tag build cp rename update commit login logout attach save load import export",
	destructive: "rm rmi",
	custom: { exec: containerExec("docker"), run: containerRun },
	subs: {
		container: {
			read: "ls list ps inspect logs top port diff stats wait",
			write: "start stop restart kill pause unpause create rename update commit cp attach export",
			destructive: "rm prune",
			custom: { exec: containerExec("docker"), run: containerRun },
		},
		image: { read: "ls list inspect history", write: "pull push tag build load save import", destructive: "rm prune" },
		volume: { read: "ls list inspect", write: "create", destructive: "rm prune" },
		network: { read: "ls list inspect", write: "create connect disconnect", destructive: "rm prune" },
		system: { read: "df info events", destructive: "prune" },
		builder: { read: "ls du", write: "build", destructive: "prune" },
		buildx: { read: "ls inspect du version imagetools", write: "build bake create use stop", destructive: "rm prune" },
		context: { read: "ls show inspect", write: "use create update import export", destructive: "rm" },
		compose: composeSpec,
		service: { read: "ls ps inspect logs", write: "create update scale rollback", destructive: "rm" },
		stack: { read: "ls ps services config", write: "deploy", destructive: "rm" },
		secret: { read: "ls inspect", write: "create", destructive: "rm" },
		config: { read: "ls inspect", write: "create", destructive: "rm" },
		node: { read: "ls ps inspect", write: "update promote demote", destructive: "rm" },
		swarm: { read: "ca", write: "init join update unlock unlock-key join-token", destructive: "leave" },
		plugin: { read: "ls inspect", write: "install enable disable upgrade set create push", destructive: "rm" },
		manifest: { read: "inspect", write: "create annotate push", destructive: "rm" },
		trust: { read: "inspect", write: "sign signer key" },
		scout: { read: "cves quickview recommendations compare" },
	},
};

export const crictlSpec: Spec = {
	globals: { valued: "-r --runtime-endpoint -i --image-endpoint -c --config -t --timeout", flags: "-D --debug -h --help -v --version" },
	read: "ps pods images inspect inspecti inspectp logs stats statsp info version imagefsinfo",
	write: "start stop stopp runp create pull exec attach port-forward update",
	destructive: "rm rmi rmp",
};


const KUBE_GLOBALS: Globals = {
	valued: "-n --namespace -s --server --context --kubeconfig --cluster --user --username --password --token --as --as-group --as-uid --request-timeout --cache-dir --client-certificate --client-key --certificate-authority --tls-server-name --vmodule --profile --profile-output -v --v --log-file --log-dir",
	flags: "-h --help --insecure-skip-tls-verify --match-server-version --disable-compression --warnings-as-errors -A --all-namespaces",
};
const kubeEscalate = (c: CmdCtx, sub: string, rest: number): Finding | null => {
	const args = c.lits.slice(rest);
	if (sub === "get" && /^(?:secrets?|secret\/.+|secrets\/.+)$/.test(args.find((v) => v && !v.startsWith("-")) ?? "") && /^(?:ya?ml|json|jsonpath.*|go-template.*|custom-columns.*|template.*)$/.test(optValue(args, "-o", "--output") ?? "")) {
		return F("unknown", "cmd.kubectl.secret-values", "Printing Secret objects with -o yaml/json/jsonpath reveals their values.", "List secrets with `kubectl get secrets` or `kubectl describe secret` (sizes only).");
	}
	if (sub === "scale" && /^0+$/.test(optValue(args, "--replicas") ?? "")) return F("destructive", "cmd.kubectl.scale-zero", "Scaling to zero replicas takes the workload down.", HINT.destructive);
	if (sub === "apply" && hasExact(args, "--prune")) return F("destructive", "cmd.kubectl.apply-prune", "`kubectl apply --prune` deletes resources missing from the manifests.", "Apply without --prune.");
	if ((sub === "replace" || sub === "apply") && hasExact(args, "--force")) return F("destructive", "cmd.kubectl.force-replace", `\`kubectl ${sub} --force\` deletes and recreates resources.`, "Apply without --force.");
	return null;
};
export const kubectlSpec: Spec = {
	globals: KUBE_GLOBALS,
	read: "get describe logs top explain api-resources api-versions version cluster-info events diff wait completion kustomize options plugin",
	write: "apply create edit patch label annotate scale autoscale set expose run cp cordon uncordon taint attach port-forward proxy debug replace certificate",
	destructive: "delete drain",
	dryRun: "--dry-run --dry-run=client --dry-run=server --dry-run=none",
	escalate: kubeEscalate,
	custom: { exec: containerExec("kubectl") },
	subs: {
		rollout: { read: "status history", write: "restart pause resume undo" },
		config: { read: "view get-contexts current-context get-clusters get-users", write: "use-context use set-context set-cluster set-credentials set unset rename-context", destructive: "delete-context delete-cluster delete-user" },
		auth: { read: "can-i whoami", write: "reconcile" },
		certificate: { write: "approve deny" },
	},
};

export const helmSpec: Spec = {
	globals: { valued: "-n --namespace --kube-context --kubeconfig --kube-apiserver --kube-as-user --kube-as-group --kube-token --kube-ca-file --kube-tls-server-name --registry-config --repository-cache --repository-config --burst-limit --qps", flags: "--debug -h --help --kube-insecure-skip-tls-verify" },
	read: "list ls status get history hist show inspect search template lint verify version env diff",
	write: "install upgrade rollback pull fetch package push test",
	destructive: "uninstall delete del un",
	dryRun: "--dry-run --dry-run=client --dry-run=server",
	subs: {
		repo: { read: "list ls", write: "add update up index remove rm" },
		dependency: { read: "list ls", write: "update up build" },
		dep: { read: "list ls", write: "update up build" },
		plugin: { read: "list ls", write: "install update uninstall" },
		registry: { write: "login logout" },
		get: { read: "all hooks manifest metadata notes values" },
		show: { read: "all chart readme values crds" },
		search: { read: "hub repo" },
	},
};

