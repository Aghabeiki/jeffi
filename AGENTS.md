# Agent contract (Pi, Claude Code, Codex)

This repo is guarded by a deterministic quality gate. Follow these rules in every change.

- Read `architecture/principles.md` and `architecture/capabilities.ts` before adding files or cross-module edges.
  Each capability has one owner and canonical entrypoints; extend them.
- Fix root causes inside the owning module. Never add compatibility shims, duplicate stores, wrapper layers,
  or raise `scripts/quality-baseline.json`. Do not weaken `scripts/quality-gate.ts`, `knip.json` or `eslint.config.mjs`.
- Unit tests (`npm run test:unit`) must be hermetic and finish in under 1000 ms per test. Daemon, Docker and SSH
  tests belong in `npm run test:integration` or `packages/e2e`.
- Run `npm run check:fast` (under 2 s: AST gate + `tsgo`) while iterating.
- Run `npm run check` (`gate` + `tsgo` + `knip` + `eslint` + `test:unit` + `check:rust`) before reporting completion.
- If a file shrank below its baseline, tighten it with `npm run gate:tighten`.
