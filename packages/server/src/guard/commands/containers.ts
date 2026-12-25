import { wordText } from "../parse/ast.ts";
import { literalArg, optionTable, parseOptions, type ParsedArgs } from "../parse/argv.ts";
import { envAssignment } from "../parse/wrappers.ts";
import { envChange } from "../rebinding.ts";
import { type Finding } from "../paths.ts";
import type { CmdCtx, Globals, Result, Spec } from "./spec.ts";
import { F, HINT, readWith, hasExact, hasFlag, optValue, psShowsEnv } from "./spec.ts";

const DOCKER_GLOBALS: Globals = {
	read: "-D -H= -c= -l= --debug --tls --tlsverify --host= --context= --log-level=",
	valued: "--config -c --context -H --host -l --log-level --tlscacert --tlscert --tlskey --url --connection --identity --root --runroot --storage-driver --storage-opt --cgroup-manager --events-backend --runtime --tmpdir --namespace -n --address -a",
	flags: "-D --debug --tls --tlsverify -v --version -h --help --remote -r --syslog",
	// Another daemon than the local one: `ssh://` runs ssh, `tcp://` and a context talk to another machine.
	judge: (words) => (words.some((v, i) => {
		const [, option, attached] = /^(-H|-c|--host|--context)=?(.*)$/.exec(words[i - 1] ?? "") ?? [];
		if (option && !attached) return !(option === "-H" || option === "--host" ? v?.startsWith("unix://") : v === "default");
		return /^(?:--host=|-H(?!$))(?!unix:\/\/)|^(?:--context=|-c(?!$))(?!default$)/.test(v ?? "");
	}) ? F("unknown", "cmd.docker.remote", "`docker -H` or `--context` acts on another Docker daemon.", "Run the command on that host directly.") : undefined),
};
/** Where a flag means a value to one subcommand only, it is listed as a flag: the value is then judged as an operand. */
const DOCKER_READS = "-aefHlqstv -n= --all --quiet --size --latest --last= --filter= --format= --no-trunc --digests --type= --follow --timestamps --tail= --since= --until= --details --no-stream --human --limit= --verbose";
const COMPOSE_READS = "-aefqt -n= --all --quiet --format= --filter= --services --status= --follow --tail= --since= --until= --timestamps --no-color --no-log-prefix --volumes --images --profiles --no-interpolate --hash= --json --no-stream --no-trunc --dry-run";
const KUBE_READS = "-Afpw -c= -l= -L= -n= -o= --all-namespaces --namespace= --context= --selector= --field-selector= --output= --sort-by= --show-labels --label-columns= --watch --no-headers --previous --tail= --since= --since-time= --timestamps --follow --container= --all-containers --containers --prefix --show-events --recursive --api-group= --namespaced= --verbs= --for= --timeout= --short --client --filename= --dry-run=? --chunk-size= --ignore-not-found --revision= --minify";
const DOCKER_EXEC_OPTIONS = optionTable({
	short: "dit", long: "detach interactive tty privileged help",
	valued: ["e env", "env-file", "u user", "w workdir", "detach-keys", "preserve-fds"],
});

/** `docker top <container> <ps options>`: the options go to `ps`. */
const top = (c: CmdCtx, rest: number, label: string): Result => {
	const container = c.lits.findIndex((v, i) => i >= rest && !v?.startsWith("-"));
	const env = container >= 0 && psShowsEnv(c.words.slice(container + 1));
	return readWith(c.words.slice(rest), DOCKER_READS, label, env ? F("unknown", "cmd.docker.top-environment", `\`${label}\` with \`e\` prints process environments, which hold passwords.`, "Leave the `e` out.") : F("read", "cmd.docker.top", `\`${label}\` only lists processes.`));
};

/** What `exec -e`, `--env-file` and `-w` change for the command inside. */
function execChanges({ values }: ParsedArgs): Finding[] {
	const out = (values.get("env") ?? []).map((w) => envChange(envAssignment(w)?.[1] ?? literalArg(w) ?? "A variable with a computed name"));
	if (values.has("env-file")) out.push(envChange("Whatever the `--env-file` holds"));
	if (values.has("workdir")) out.push(F("dynamic", "cmd.docker.exec-workdir", "`exec -w` runs the command in another folder, so relative paths are not exact.", "Use absolute paths and leave -w out."));
	return out.filter((f) => f !== undefined);
}

const containerExec = (kind: "docker" | "kubectl") => (c: CmdCtx, rest: number, label: string): Result => {
	if (kind === "kubectl") {
		const sep = c.lits.indexOf("--", rest);
		if (sep < 0) return F("unknown", "cmd.kubectl.exec", "`kubectl exec` without `--` does not show the command exactly.", "Use `kubectl exec <pod> -- <command>`.");
		const cmd = c.words.slice(sep + 1);
		if (!cmd.length) return F("unknown", "bash.missing-command", "`kubectl exec` has no command.", "Name the command after --.");
		c.inner(cmd, { stdin: hasFlag(c.lits.slice(rest, sep), "-i", "--stdin") ? c.stdin : { kind: "tty" } });
		return readWith(c.words.slice(rest, sep), "-itq -c= -n= --container= --stdin --tty --quiet --namespace= --context=", label, F("read", "cmd.kubectl.exec", "`kubectl exec` runs the command after -- in a pod; that command is classified separately."));
	}
	const parsed = parseOptions(c.words.slice(rest), DOCKER_EXEC_OPTIONS, { leading: true, singleValues: true });
	if (parsed.kind === "uncertain") return F("unknown", "bash.unknown-option", `Cannot read the \`${label}\` options at \`${wordText(parsed.word)}\`.`, "Use standard exec options.");
	const [container, ...cmd] = parsed.operands;
	if (!container || !cmd.length) return F("unknown", "bash.missing-command", `\`${label}\` has no command.`, "Name the container and the command.");
	if (literalArg(container) === null) return F("dynamic", "bash.dynamic-target", `The container \`${wordText(container)}\` is not named exactly.`, "Name the container literally.");
	c.inner(cmd, { stdin: parsed.flags.has("interactive") ? c.stdin : { kind: "tty" } });
	return [parsed.flags.has("privileged")
		? F("write", "cmd.docker.exec-privileged", "`docker exec --privileged` gives the command full host capabilities.", HINT.destructive)
		: F("read", "cmd.docker.exec", "`docker exec` runs a command in a container; that command is classified separately."), ...execChanges(parsed)];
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
	globals: { valued: "-f --file -p --project-name --profile --env-file --project-directory --ansi --progress --parallel", flags: "--compatibility --dry-run --all-resources -h --help -v --version", read: "-f= -p= --file= --project-name= --profile= --project-directory= --ansi= --progress= --compatibility --dry-run" },
	options: COMPOSE_READS,
	read: "ps logs config ls images top version port events convert stats",
	write: "up start stop restart pull build create kill pause unpause push cp scale watch wait attach",
	destructive: "rm",
	dryRun: { words: "--dry-run", of: "up start stop restart pull build create push rm kill pause unpause" },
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
			return [F("read", "cmd.compose.exec", "`compose exec` runs a command in a service container; that command is classified separately."), ...execChanges(parsed)];
		},
		run: (c, rest, label) => F("write", "cmd.compose.run", `\`${label}\` starts a one-off container.`),
	},
};
export const dockerSpec: Spec = {
	globals: DOCKER_GLOBALS,
	options: DOCKER_READS,
	read: "ps images inspect logs stats version info events port diff history search wait",
	write: "start stop restart kill pause unpause create pull push tag build cp rename update commit login logout attach save load import export",
	destructive: "rm rmi",
	custom: { exec: containerExec("docker"), run: containerRun, top },
	subs: {
		container: { options: DOCKER_READS,
			read: "ls list ps inspect logs port diff stats wait",
			write: "start stop restart kill pause unpause create rename update commit cp attach export",
			destructive: "rm prune",
			custom: { exec: containerExec("docker"), run: containerRun, top },
		},
		image: { options: DOCKER_READS, read: "ls list inspect history", write: "pull push tag build load save import", destructive: "rm prune" },
		volume: { options: DOCKER_READS, read: "ls list inspect", write: "create", destructive: "rm prune" },
		network: { options: DOCKER_READS, read: "ls list inspect", write: "create connect disconnect", destructive: "rm prune" },
		system: { options: DOCKER_READS, read: "df info events", destructive: "prune" },
		builder: { options: DOCKER_READS, read: "ls du", write: "build", destructive: "prune" },
		buildx: { options: DOCKER_READS, read: "ls inspect du version", write: "build bake create use stop", destructive: "rm prune", subs: { imagetools: { options: DOCKER_READS, read: "inspect", write: "create" } } },
		context: { options: DOCKER_READS, read: "ls show inspect", write: "use create update import export", destructive: "rm" },
		compose: composeSpec,
		service: { options: DOCKER_READS, read: "ls ps inspect logs", write: "create update scale rollback", destructive: "rm" },
		stack: { options: DOCKER_READS, read: "ls ps services config", write: "deploy", destructive: "rm" },
		secret: { options: DOCKER_READS, read: "ls inspect", write: "create", destructive: "rm" },
		config: { options: DOCKER_READS, read: "ls inspect", write: "create", destructive: "rm" },
		node: { options: DOCKER_READS, read: "ls ps inspect", write: "update promote demote", destructive: "rm" },
		swarm: { options: DOCKER_READS, read: "ca", write: "init join update unlock unlock-key join-token", destructive: "leave" },
		plugin: { options: DOCKER_READS, read: "ls inspect", write: "install enable disable upgrade set create push", destructive: "rm" },
		manifest: { options: DOCKER_READS, read: "inspect", write: "create annotate push", destructive: "rm" },
		trust: { options: DOCKER_READS, read: "inspect", write: "sign signer key" },
		scout: { options: DOCKER_READS, read: "cves quickview recommendations compare" },
	},
};

export const crictlSpec: Spec = {
	globals: { valued: "-r --runtime-endpoint -i --image-endpoint -c --config -t --timeout", flags: "-D --debug -h --help -v --version", read: "-D --debug" },
	options: "-aqslv -f= -o= -n= --all --quiet --output= --name= --state= --image= --label= --last= --latest --no-trunc --tail= --since= --timestamps --follow --verbose",
	read: "ps pods images inspect inspecti inspectp logs stats statsp info version imagefsinfo",
	write: "start stop stopp runp create pull exec attach port-forward update",
	destructive: "rm rmi rmp",
};


const KUBE_GLOBALS: Globals = {
	read: "-A -n= --all-namespaces --namespace= --context= --request-timeout=",
	valued: "-n --namespace -s --server --context --kubeconfig --cluster --user --username --password --token --as --as-group --as-uid --request-timeout --cache-dir --client-certificate --client-key --certificate-authority --tls-server-name --vmodule --profile --profile-output -v --v --log-file --log-dir",
	flags: "-h --help --insecure-skip-tls-verify --match-server-version --disable-compression --warnings-as-errors -A --all-namespaces",
};
/** Every `-o` value: `-o yaml`, `-oyaml`, `-Ao=yaml`, `--output=yaml`. */
const outputs = (args: readonly (string | null)[]) => args.flatMap((v, i) => {
	const found = /^(?:-[Aw]*o=?|--output(?:=|$))(.*)$/.exec(v ?? "");
	return found ? [found[1] || (args[i + 1] ?? "")] : [];
});
/** A resource word that names Secrets, alone or in a list (`cm,secret`, `Secret/db`). */
const namesSecret = (v: string | null) => !!v && !v.startsWith("-") && v.split(",").some((one) => /^secrets?(?:\.v1\.?)?(?:\/.*)?$/i.test(one));
const kubeEscalate = (c: CmdCtx, sub: string, rest: number): Finding | null => {
	const args = c.lits.slice(rest);
	// A file may name Secrets, and then `get -f` prints them.
	if (sub === "get" && (args.some(namesSecret) || args.some((v) => /^(?:-[Apw]*f|--filename)/.test(v ?? ""))) && outputs(args).some((format) => format !== "wide" && format !== "name")) {
		return F("unknown", "cmd.kubectl.secret-values", "Printing Secret objects with -o yaml/json/jsonpath reveals their values.", "List secrets with `kubectl get secrets` or `kubectl describe secret` (sizes only).");
	}
	if (sub === "scale" && /^0+$/.test(optValue(args, "--replicas") ?? "")) return F("destructive", "cmd.kubectl.scale-zero", "Scaling to zero replicas takes the workload down.", HINT.destructive);
	if (sub === "apply" && hasExact(args, "--prune")) return F("destructive", "cmd.kubectl.apply-prune", "`kubectl apply --prune` deletes resources missing from the manifests.", "Apply without --prune.");
	if ((sub === "replace" || sub === "apply") && hasExact(args, "--force")) return F("destructive", "cmd.kubectl.force-replace", `\`kubectl ${sub} --force\` deletes and recreates resources.`, "Apply without --force.");
	return null;
};
export const kubectlSpec: Spec = {
	globals: KUBE_GLOBALS,
	options: KUBE_READS,
	read: "get describe logs top explain api-resources api-versions version cluster-info events diff wait completion kustomize options",
	write: "apply create edit patch label annotate scale autoscale set expose run cp cordon uncordon taint attach port-forward proxy debug replace certificate",
	destructive: "delete drain",
	dryRun: { words: "--dry-run --dry-run=client --dry-run=server", of: "apply create edit patch label annotate scale autoscale set expose run delete drain cordon uncordon taint replace" },
	escalate: kubeEscalate,
	custom: { exec: containerExec("kubectl") },
	subs: {
		plugin: { options: KUBE_READS, read: "list" },
		rollout: { options: KUBE_READS, read: "status history", write: "restart pause resume undo" },
		config: { options: KUBE_READS, read: "view get-contexts current-context get-clusters get-users", write: "use-context use set-context set-cluster set-credentials set unset rename-context", destructive: "delete-context delete-cluster delete-user" },
		auth: { options: KUBE_READS, read: "can-i whoami", write: "reconcile" },
		certificate: { options: KUBE_READS, write: "approve deny" },
	},
};

const HELM_READS = "-Aaqr -f= -l= -m= -n= -o= -s= --all --all-namespaces --namespace= --output= --values= --filter= --selector= --max= --short --date --revision= --kube-context= --set= --version= --release-name --dry-run=? --show-only= --deployed --failed --pending --uninstalled";
export const helmSpec: Spec = {
	globals: { valued: "-n --namespace --kube-context --kubeconfig --kube-apiserver --kube-as-user --kube-as-group --kube-token --kube-ca-file --kube-tls-server-name --registry-config --repository-cache --repository-config --burst-limit --qps", flags: "--debug -h --help --kube-insecure-skip-tls-verify", read: "-n= --namespace= --kube-context= --debug" },
	options: HELM_READS,
	read: "list ls status get history hist show inspect search template lint verify version env",
	write: "install upgrade rollback pull fetch package push test",
	destructive: "uninstall delete del un",
	dryRun: { words: "--dry-run --dry-run=client --dry-run=server", of: "install upgrade uninstall delete del un rollback" },
	subs: {
		repo: { options: HELM_READS, read: "list ls", write: "add update up index remove rm" },
		dependency: { options: HELM_READS, read: "list ls", write: "update up build" },
		dep: { options: HELM_READS, read: "list ls", write: "update up build" },
		plugin: { options: HELM_READS, read: "list ls", write: "install update uninstall" },
		registry: { options: HELM_READS, write: "login logout" },
		// `all`, `hooks` and `manifest` print the release's Secret objects.
		get: { options: HELM_READS, read: "metadata notes values" },
		show: { options: HELM_READS, read: "all chart readme values crds" },
		search: { options: HELM_READS, read: "hub repo" },
	},
};

