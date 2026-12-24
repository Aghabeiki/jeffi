# Jeffi architecture principles

These rules are enforced by `npm run check`. The machine-readable half lives in `architecture/capabilities.ts`
(owners, sinks, entrypoints) and `scripts/quality-gate.ts` (the AST gate). When a rule and the code disagree, fix the code.

## 1. First principles, root-cause fixes, zero layering

- Understand why the existing code fails before editing it. Fix the broken abstraction where it lives.
- Never add a compatibility shim, adapter wrapper, duplicate store, or parallel helper next to the code that is wrong.
- A bugfix inside an existing capability that introduces a new wrapper layer is a design failure; change the owner instead.
- Do not add a `getEnv()`-style accessor to dodge a rule. Move the input to the boundary (section 4).

## 2. One capability, one owner

Every capability and low-level sink has exactly one owner, listed in `architecture/capabilities.ts`:

- `node:sqlite` databases: `packages/server/src/store/` and the few stores listed as owners.
- The `bw` CLI: `packages/server/src/vault/`. The `docker` CLI and noVNC: `packages/server/src/browser/` and the web live view.
- `ssh` subprocesses, host keys and trust: `packages/server/src/hosts/`.
- Call-context memo keys: `CALL_MEMO` in `packages/server/src/approvals/call-context.ts`. A literal `.memo("jeffi.…")` is rejected.
- Programs that run other commands (shells, `sudo`-likes, wrappers, runners): `packages/server/src/guard/parse/wrappers.ts`. A list of two or more of those names elsewhere in `guard/` is rejected; import its sets.
- Settings CRUD: the generic `settings_get` / `settings_save` RPC over `SETTINGS_SPECS`. No new bespoke `*_get` / `*_save` / `*_view` frames;
  the frames that exist are frozen in `scripts/quality-baseline.json`.
- Secret redaction and masking: `packages/server/src/guard/redact.ts`, `packages/server/src/vault/mask.ts`.

Extend the owner's entrypoint. Never open or wrap the raw sink elsewhere. A new capability gets a `CAPABILITIES` entry in the same change.

## 3. Strict acyclic layering

- `packages/shared` imports nothing from the other packages.
- `packages/web` imports `packages/shared` only, never `packages/server`.
- Production code never imports `test/` or `mock/` (only `packages/web/src/main.tsx` loads the dev mock).
- `packages/server` modules form a DAG: zero runtime import cycles, checked by the gate (type-only imports are erased and not edges).
- `packages/server/src/approvals/call-context.ts` imports nothing. `packages/server/src/browser/gate.ts` and
  `packages/server/src/hosts/resolve.ts` never import `packages/server/src/approvals/gate.ts`.
- `packages/server/src/memory/quarantine.ts` never touches `node:fs`; persistence goes through the store.

## 4. Explicit, injectable boundaries

- Side-effectful inputs (environment, clocks, paths, network transports) enter through constructor or function options
  (`env: NodeJS.ProcessEnv = process.env`, `options.env ?? process.env`), never as a global read mid-method.
- `process.env` may be read directly only in boot/CLI entrypoints (`packages/server/src/config/index.ts`, `main.ts`, `auth/cli.ts`)
  and when building a child process environment.
- An empty `catch {}` needs a comment saying why ignoring the error is safe. Promises are awaited, returned, or explicitly `void`ed.

## 5. Test discipline: the `< 1 s` unit rule

- Every test in the `unit` Vitest project (`UNIT_TESTS` in `packages/server/vitest.config.ts`) is hermetic and finishes well under
  `1000 ms` (`testTimeout`). Use fake timers and in-memory doubles; never `sleep()` or boot the daemon for unit logic.
- Full-daemon, Docker, SSH and rig tests belong to the `integration` project or `packages/e2e`.
- A new rule in the gate ships with a fixture test in `packages/server/test/quality-gate.test.ts`.

## 6. Mandatory machine gate

- Every change passes `npm run check`: `scripts/quality-gate.ts`, `tsgo` typecheck (which also compiles `architecture/capabilities.ts`),
  `knip` (unused files, unused and unlisted dependencies, unresolved imports), `eslint`, `test:unit`, and the `gatekeeper` Rust checks
  (`cargo fmt --check`, `clippy -D warnings`, `cargo test`).
- Files stay at or under 650 lines. Larger legacy files are capped by `fileMaxLines` in `scripts/quality-baseline.json`.
- Baselines only ratchet downward: run `npm run gate:tighten` after shrinking a file; never raise an entry or add a frame to
  `allowedActionFrames` to make the gate pass.
