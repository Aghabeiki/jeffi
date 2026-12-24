---
name: architecture-review
description: Pre-change and post-change architectural review against Jeffi's capability ownership registry, zero-layering rules, and deterministic quality gate. Invoke before adding new files/modules, changing cross-module boundaries, or reviewing refactors.
---

# Architecture review

## 1. Locate the single owner first

Read `architecture/capabilities.ts` (`CAPABILITIES`) and `architecture/principles.md` before creating files or helpers.
Identify which owner and canonical entrypoint holds the behavior or the underlying sink:
`SettingsDb`, `SettingsStore`, `SETTINGS_SPECS`, `MemoryStore`, `CALL_MEMO`, `createGuard`,
`redactText` / `SecretMask`, `HostManager`, `VaultRuntime`, `BrowserManager`, `OriginPolicy`.

## 2. Root-cause and anti-layering check

Answer in one sentence: what exact invariant or assumption in the existing owner is wrong, and why can't it be
fixed in place? Reject plans that add:

- adapter wrappers around an existing owner
- parallel state maps or duplicate stores
- bespoke `*_get` / `*_save` / `*_view` protocol frames (use the generic settings RPC)
- `getEnv()` shims or compatibility aliases

## 3. Boundaries and fast tests

- 0 runtime import cycles.
- Layer isolation: `shared` imports nothing; `web` imports `shared` only; `call-context.ts` is a 0-import leaf.
- Environment enters through an injectable `env = process.env` parameter, never read deep inside modules.
- Unit tests are hermetic and under 1000 ms (`UNIT_TESTS` in `packages/server/vitest.config.ts`); anything needing
  a daemon, Docker or SSH goes to `test:integration` or `packages/e2e`.

## 4. Run the deterministic gate

Run `npm run check` (`gate` + `tsgo` + `knip` + `eslint` + `test:unit` + `check:rust`).
Use `npm run check:fast` while iterating. If a file shrank below its baseline in `scripts/quality-baseline.json`,
tighten it downward with `npm run gate:tighten`. Never raise a baseline.
