# Contributing

Ideas and bug reports are welcome: use the issue forms. For a larger change, open an issue first.

## Before you write code

Read `architecture/principles.md` and `architecture/capabilities.ts`. Each capability has **one owner** with its
entry points: extend it. Fix a problem inside the module that owns it, without shims, second stores or wrapper layers.

## Checks

You need Node 24 (and Rust for the gatekeeper). Run `npm ci` once.

```sh
npm run check:fast    # while you work: structure gate and types
npm run check         # before a pull request: also dead code, lint, unit tests and the Rust checks
```

Unit tests are hermetic and take under 1 second each. Tests that need a daemon, Docker or SSH go in
`npm run test:integration` or `packages/e2e`. Do not raise `scripts/quality-baseline.json` or weaken the gate, knip or
eslint settings; if a file became smaller, run `npm run gate:tighten`.

## Pull requests

GitHub runs the same checks on every pull request. `main` takes only pull requests that are up to date and passed them;
for someone new to the project, the maintainer starts them by hand. Say what changes for the user. Leave the version
number alone: the maintainer sets it, and writes the changelog, for a release. If you add or update a dependency, run
`npm run notices` and commit the result.

More on running and testing: [docs/DEVELOPING.md](docs/DEVELOPING.md). Contributions are under the
[Apache-2.0 license](LICENSE). Never put keys, addresses or chat content in code, tests or issues.
