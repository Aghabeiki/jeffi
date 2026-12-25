# Developing Jeffi

How to build, test and release it. What the parts do: [REFERENCE.md](REFERENCE.md). Rules for changes:
[CONTRIBUTING.md](../CONTRIBUTING.md). Requires Node 24, npm, the OpenSSH client tools, and Docker for the rig and the
images.

## Build the add-on yourself

Home Assistant pulls `ghcr.io/aghabeiki/jeffi:<version>` (the `version` in `jeffi/config.yaml`) for the host's
architecture. To publish your own build, from a checkout of this repository:

```sh
docker login ghcr.io
docker buildx build --platform linux/amd64,linux/arm64 \
  -t ghcr.io/aghabeiki/jeffi:1.1.0 --push .
```

Use your own registry path here and in `image:` of `jeffi/config.yaml`.

**A private image.** In Home Assistant: **Settings → Add-ons → Add-on Store → ⋮ → Registries**, add `ghcr.io` with a
GitHub username and a personal access token with `read:packages`.

**As a local add-on** (no repository in the store): with the Home Assistant SSH add-on, or any SSH access to `/addons`,
run from the checkout:

```sh
scripts/install-ha-local.sh <user@ha-host>
```

It copies the add-on definition, its docs and its two pictures from `jeffi/` to `/addons/jeffi/`. Then
**Add-on Store → ⋮ → Check for updates**, and install **Jeffi** from "Local add-ons".

## Release

1. In a pull request, set the new version in `jeffi/config.yaml`, `package.json`, `package-lock.json`, `VERSION` in
   `packages/server/src/api/server.ts` and the build command above, and put it at the top of `CHANGELOG.md`. A unit test
   compares them. If a dependency or a pinned program changed, run `npm run notices`.
2. A new minor version also raises the Home Assistant integration: `MIN_SERVER_VERSION` in `const.py`, the version in
   `manifest.json` and the two texts that name it, in `deploy/ha-custom-component` and in the identical copy under
   `packages/server/skills/jeffi-setup/custom_components`, and the version that `jeffi-setup/SKILL.md` names beside
   `version_mismatch`. The same test checks that. Also raise the versions that
   `deploy/ha-custom-component/tests/test_config_flow.py` reports as new enough and as too old. A patch leaves the
   integration alone unless its files changed.
3. Run what GitHub does not: `npm run test:ha-component`, `npm run e2e` and `npm run test:integration`.
4. Merge the pull request, then push a tag on `main` that is exactly the version, without a `v`. Only the maintainer can.

`.github/workflows/release.yml` checks that the tag is on `main` and equals the add-on version, runs the checks, builds
the four images on an amd64 and an arm64 runner, and then joins them into `ghcr.io/aghabeiki/jeffi` (`<version>`, `latest`),
`/gatekeeper:1`, `/gatekeeper-ssh:1` and `/browser:1`. Afterwards, check that the images can be pulled without
a login; a package that is private needs to be made public once.

## Develop

```sh
npm run dev:server        # the server with tsx watch; dev:faux adds AGENT_DEV_FAUX=1
npm run dev:web           # Vite on :5173, proxies /ws and /api to the server on 127.0.0.1:7420 (AGENT_URL overrides)
npm run dev:mock -w @jeffi/web   # UI against the in-browser mock agent, no daemon; type `help` there
npm run typecheck         # every workspace
```

The server runs its TypeScript sources directly (tsx in development, Node's type stripping in the image), so
`erasableSyntaxOnly` is on: no enums, namespaces or parameter properties.

## Quality gate

- `npm run check`: AST gate, `tsgo`, knip, eslint, unit tests and the gatekeeper Rust checks (about 10 s).
- `npm run check:fast`: AST gate plus `tsgo` only (under 2 s); run it while iterating.
- `npm run test:unit`: hermetic unit tests, each under 1 s.
- Rules live in `architecture/principles.md`; one owner per capability in `architecture/capabilities.ts`.

## Test

```sh
npm test -w @jeffi/server                 # unit + WebSocket API tests (faux model, local "hosts", fake bw)
RIG_SEED=$PWD/rig/.state/rig-seed.json npm test -w @jeffi/server   # plus real SSH against the rig
npm test -w @jeffi/web                    # state layer and lib tests
(cd gatekeeper && cargo test)                    # the gatekeeper's unit tests
```

With Docker and the browser image present, the server suite also runs the browser integration tests with both backends
and the gatekeeper against the real Docker (`test/gatekeeper.test.ts`; it builds the gatekeeper with cargo), including
the VNC live view against the real x11vnc (`test/browser-docker.test.ts`); `test/browser-vnc.test.ts` covers the VNC
endpoint and bridge without Docker (a fake x11vnc).

The Home Assistant component (`deploy/ha-custom-component`) is tested inside real Home Assistant code with the
official harness, `pytest-homeassistant-custom-component`, pinned in `deploy/ha-custom-component/tests/requirements-test.txt`
(Home Assistant 2026.2.3, Python 3.13). It is part of the release checks, next to integration and e2e, and is not in
`npm run check` because it needs Docker and network:

```bash
npm run test:ha-component   # a throwaway python:3.13 container; the repo is mounted read-only; nothing is installed on the host
```

Tests never use a real Bitwarden account (`packages/server/test/fixtures/fake-bw.mjs`), a real model provider, a
real push service or the public web.

### The rig

```sh
rig/up.sh            # build + start jeffi-rig-lab (:22201, lab) and jeffi-rig-prod (:22202, prod), users ops and
                     # admin, write rig/.state/rig-seed.json (a test-only seed for the hosts database). Idempotent.
rig/down.sh          # remove the containers (--purge also removes keys and the image)
```

### End to end

```sh
npx playwright install chromium     # once
npm run e2e
```

`npm run e2e` takes the rig lock, brings the rig up, builds the web UI, and for each test starts a real server
(`node --import tsx`, scripted faux model, the real guard, the rig as inventory, a fresh data dir and port), then
drives Chromium against it. It covers auth, host-key trust, real tool output and diffs, the guard and approvals,
redaction, durability (kill -9 with an approval pending, and with a sub-agent and a parked vault call
all in flight), reconnects and a frozen daemon, run control, the vault,
sub-agents/research/MCP/memory, Settings → Models, the browser (as a local process, and in the production shape:
the server's container without Docker next to the gatekeeper's, from `docker-compose.yml` + `packages/e2e/compose.e2e.yml`;
global-setup builds both images, `E2E_SKIP_IMAGES=1` skips that), the browser live view over VNC through a
cookie-dropping gateway (take control, click and type on desktop, tap and the keyboard path on a phone, scale, pinch,
full screen; `tests/browser-live.spec.ts`, screens as `live-*.png`, to `$LIVE_SHOTS` if set), and desktop/phone
screenshots of every main screen (`packages/e2e/tests/screens.spec.ts`, written to `screens/`).

Each run writes to its own `packages/e2e/test-results/<run>/` and `playwright-report/<run>/`. **The rig cannot be
shared by concurrent runs**: a second `npm run e2e` while one is running stops at once (lock file
`rig/.state/e2e.lock`; a lock left by a killed run is taken over). `E2E_SKIP_BUILD=1` and `E2E_SKIP_RIG=1` skip the
setup steps; `E2E_KEEP=1` keeps each test's data dir.
