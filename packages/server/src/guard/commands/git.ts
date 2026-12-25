import { wordText } from "../parse/ast.ts";
import { literalArg } from "../parse/argv.ts";
import { parseGitInvocation, parseGitSubOptions } from "../parse/gitArgs.ts";
import { classifyPath, type Finding } from "../paths.ts";
import type { Handler } from "./spec.ts";
import { F, HINT, hasExact, hasFlag, isListed, optValue } from "./spec.ts";
import { READ_VERBS } from "./tables.ts";

// `REV:path` and `:0:path` print a file out of the repository; `:/text` searches commit messages.
const REV_PATH = /^(?::[0-3]:|[^:]*:(?!\/))(.+)$/s;
const PRINTS_BLOBS = new Set(["show", "cat-file", "diff", "grep"]);

/** The files a command names as `REV:path`, judged as reads of `path`, also from the folders `-C` names. */
function revisionReads(args: readonly (string | null)[], folders: readonly (string | null)[], rules: Parameters<typeof classifyPath>[2]): Finding | null {
	const from = folders.filter((f) => f !== null);
	for (const arg of args) {
		const path = arg === null || arg.startsWith("-") ? undefined : REV_PATH.exec(arg)?.[1];
		if (!path) continue;
		for (const candidate of [path, ...from.map((f) => `${f}/${path}`)]) {
			const found = classifyPath(candidate, "read", rules);
			if (found) return found;
		}
	}
	return null;
}

const GIT_WRITE = new Set(["fetch", "pull", "add", "commit", "checkout", "switch", "merge", "rebase", "cherry-pick", "revert", "stash", "tag", "branch", "remote", "config", "init", "clone", "push", "am", "apply", "mv", "rm", "restore", "reset", "clean", "worktree", "submodule", "notes", "gc", "prune", "repack", "maintenance", "bisect", "sparse-checkout", "lfs", "archive", "bundle", "format-patch", "update-index", "update-ref", "symbolic-ref", "pack-refs", "replace", "filter-branch", "filter-repo", "bugreport"]);

export const git: Handler = (c) => {
	const inv = parseGitInvocation(c.words);
	if (inv.kind === "uncertain") return F("dynamic", "bash.dynamic-subcommand", `Cannot read the git command at \`${wordText(inv.word)}\`.`, "Write the git subcommand and options literally.");
	const { globals, sub, args } = inv;
	const out: Finding[] = [];
	const cfg = globals.values.get("c") ?? [];
	if (globals.flags.has("config-env") || cfg.some((w) => !isListed(READ_VERBS["git -c"], [literalArg(w)?.split("=")[0] ?? null]))) {
		out.push(F("dynamic", "cmd.git.exec-config", "`git -c` can set a config key that runs a program (alias, pager, hooks, filters).", "Run git without `-c`."));
	}
	if (!sub) return [...out, F("read", "cmd.git.help", "`git` without a subcommand prints help.")];
	const lits = args.map((w) => literalArg(w));
	const label = `git ${sub}`;
	const opts = parseGitSubOptions(sub, args);
	const parsed = opts?.kind === "parsed" ? opts : null;
	const flag = (...names: string[]) => names.some((n) => parsed?.flags.has(n)) || hasFlag(lits, ...names.map((n) => (n.length === 1 ? `-${n}` : `--${n}`)));
	const first = lits.find((v) => v === null || !v.startsWith("-"));
	const reads = (table: string, word: string | null | undefined) => isListed(READ_VERBS[table], [word ?? null]);
	const D = (rule: string, reason: string, hint = HINT.destructive) => F("destructive", `cmd.git.${rule}`, reason, hint);
	switch (sub) {
		case "push": {
			const refspecs = (parsed?.operands ?? []).map((w) => literalArg(w));
			if (flag("force", "f", "force-with-lease", "force-if-includes") || refspecs.some((v) => v?.startsWith("+")) || lits.some((v) => v !== null && /^--force-with-lease/.test(v))) out.push(D("push-force", "A force push overwrites history on the remote.", "Push without force, or ask the owner."));
			else if (flag("delete", "d", "mirror", "prune") || refspecs.slice(1).some((v) => v?.startsWith(":"))) out.push(D("push-delete", "This push deletes or mirrors remote refs.", "Never delete remote branches; ask the owner."));
			else out.push(F("write", "cmd.git.push", "`git push` publishes commits to a remote."));
			break;
		}
		case "reset":
			out.push(flag("hard", "merge", "keep") ? D("reset-hard", "`git reset --hard` discards uncommitted work.", "Commit or stash first; use `git status` to check.") : F("write", "cmd.git.reset", "`git reset` moves HEAD or unstages files."));
			break;
		case "clean":
			out.push(flag("n", "dry-run") && !flag("f", "force") ? F("read", "cmd.git.clean-dry-run", "`git clean -n` only lists what would be deleted.") : D("clean", "`git clean -f` deletes untracked files for good.", "Run `git clean -n` first and delete exact paths."));
			break;
		case "checkout":
			out.push(parsed?.separator !== undefined || flag("f", "force") || lits.includes(".") ? D("checkout-discard", "This checkout overwrites uncommitted changes.", "Commit or stash first.") : F("write", "cmd.git.checkout", "`git checkout` switches branches."));
			break;
		case "restore":
			out.push(flag("staged", "S") && !flag("worktree", "W") ? F("write", "cmd.git.restore-staged", "`git restore --staged` only unstages.") : D("restore", "`git restore` discards uncommitted changes in files.", "Commit or stash first."));
			break;
		case "switch":
			out.push(flag("discard-changes", "f", "force") ? D("switch-discard", "`git switch --discard-changes` drops uncommitted work.") : F("write", "cmd.git.switch", "`git switch` changes branches."));
			break;
		case "stash":
			if (reads("git stash", lits[0])) out.push(F("read", "cmd.git.stash-list", "`git stash list/show` only reads stashes."));
			else if (first === "drop" || first === "clear") out.push(D("stash-drop", `\`git stash ${first}\` deletes stashed work.`));
			else out.push(F("write", "cmd.git.stash", "`git stash` saves and resets uncommitted work."));
			break;
		case "branch":
			if (flag("D") || ((flag("d", "delete")) && flag("f", "force"))) out.push(D("branch-delete-force", "`git branch -D` deletes a branch even if unmerged."));
			else if (lits.every((v) => reads("git branch", v))) out.push(F("read", "cmd.git.branch-list", "`git branch` with list options only lists branches."));
			else out.push(F("write", "cmd.git.branch", "`git branch` creates, renames or deletes a branch."));
			break;
		case "tag":
			out.push(lits.every((v) => reads("git tag", v)) ? F("read", "cmd.git.tag-list", "`git tag` with list options only lists tags.") : flag("d", "delete") ? F("write", "cmd.git.tag-delete", "`git tag -d` deletes a local tag.") : F("write", "cmd.git.tag", "`git tag` creates a tag."));
			break;
		case "remote":
			out.push(!first || reads("git remote", first) || lits.every((v) => v === "-v" || v === "--verbose") ? F("read", "cmd.git.remote-list", "`git remote` only lists remotes.") : F("write", "cmd.git.remote", `\`git remote ${first ?? ""}\` changes remotes.`));
			break;
		case "config":
			out.push(flag("get", "get-all", "get-regexp", "list", "l", "show-origin", "get-urlmatch") || (lits.length === 1 && first) || reads("git config", first) ? F("read", "cmd.git.config-get", "This `git config` only reads settings.") : F("write", "cmd.git.config", "`git config` changes settings."));
			break;
		case "reflog":
			if (first === "expire" || first === "delete" || first === "drop") out.push(D("reflog-expire", `\`git reflog ${first}\` deletes the safety net for lost commits.`));
			else out.push(!first || reads("git reflog", first) ? F("read", "cmd.git.reflog", "`git reflog` only reads history.") : F("write", "cmd.git.reflog-other", "`git reflog` with this word is not a form the guard knows as a read."));
			break;
		case "gc":
		case "prune":
			out.push(sub === "prune" || lits.some((v) => v !== null && /^--prune(?:=now)?$/.test(v)) ? D("prune", `\`${label}\` permanently deletes unreachable commits.`) : F("write", "cmd.git.gc", "`git gc` repacks the repository."));
			break;
		case "update-ref":
			out.push(flag("d") ? D("update-ref-delete", "`git update-ref -d` deletes a ref directly.") : F("write", "cmd.git.update-ref", "`git update-ref` moves a ref."));
			break;
		case "filter-branch":
		case "filter-repo":
			out.push(D("rewrite-history", `\`${label}\` rewrites the whole history.`));
			break;
		case "worktree":
			out.push(reads("git worktree", first) ? F("read", "cmd.git.worktree-list", "`git worktree list` only lists worktrees.") : first === "remove" && flag("f", "force") ? D("worktree-remove-force", "`git worktree remove --force` deletes a worktree with its changes.") : F("write", "cmd.git.worktree", "`git worktree` changes worktrees."));
			break;
		case "submodule":
			out.push(!first || reads("git submodule", first) ? F("read", "cmd.git.submodule-status", "`git submodule status` only reads.") : first === "foreach" ? F("dynamic", "cmd.git.submodule-foreach", "`git submodule foreach` runs a shell command in each submodule.", "Run the command in each submodule directly.") : F("write", "cmd.git.submodule", `\`git submodule ${first}\` changes submodules.`));
			break;
		case "bisect":
			out.push(first === "run" ? F("dynamic", "cmd.git.bisect-run", "`git bisect run` runs a script repeatedly.", "Bisect by hand.") : F("write", "cmd.git.bisect", "`git bisect` checks out commits."));
			break;
		default:
			if (isListed(READ_VERBS.git, [sub])) {
				const outFile = optValue(lits, "--output", "-o");
				const secret = PRINTS_BLOBS.has(sub) ? revisionReads(lits, (globals.values.get("C") ?? []).map(literalArg), c.rules) : null;
				if (secret) out.push(secret);
				if ((sub === "diff" || sub === "show" || sub === "log" || sub === "format-patch") && outFile) {
					out.push(classifyPath(outFile, "write", c.rules) ?? F("write", "cmd.git.output", `\`${label} --output\` writes a file.`));
				} else if (sub === "grep" && lits.some((v) => /^-[A-Za-z]*O/.test(v ?? ""))) out.push(F("dynamic", "cmd.git.grep-pager", "`git grep -O` opens the matches in a program.", "Drop the option."));
				else if (sub === "ls-remote" && lits.some((v) => v === null || v.startsWith("-u") || v.includes("::"))) out.push(F("dynamic", "cmd.git.ls-remote-helper", "`git ls-remote` with `-u` or a `::` address runs a program.", "Name a plain remote or URL."));
				else if (hasExact(lits, "--ext-diff") || hasExact(lits, "--textconv")) out.push(F("dynamic", "cmd.git.ext-diff", "`--ext-diff`/`--textconv` run configured external programs.", "Drop the option."));
				else out.push(F("read", `cmd.git.${sub}`, `\`${label}\` only reads the repository.`));
			} else if (GIT_WRITE.has(sub)) out.push(F("write", `cmd.git.${sub}`, `\`${label}\` changes the repository or its remotes.`));
			else out.push(F("unknown", `cmd.git.${sub}`, `\`${label}\` is not a git subcommand the guard knows (it may be an alias).`, "Use a standard git subcommand."));
	}
	return out;
};

