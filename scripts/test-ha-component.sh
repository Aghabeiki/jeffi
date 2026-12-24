#!/usr/bin/env bash
# Runs the Home Assistant component's tests (deploy/ha-custom-component/tests) in the official test harness,
# pytest-homeassistant-custom-component, inside a throwaway Docker container. Needs Docker and network.
# Nothing is installed on the host; the repo is mounted read-only and the container writes only to a tmp dir.
set -euo pipefail

# The full image, not -slim: the harness builds lru-dict, which needs a compiler. 3.13 is what HA 2026.2 runs on.
IMAGE="${HA_COMPONENT_TEST_IMAGE:-python:3.13}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

docker run --rm \
  --volume "$ROOT/deploy/ha-custom-component:/component:ro" \
  --user "$(id -u):$(id -g)" \
  --volume "$SCRATCH:/scratch" \
  --env HOME=/scratch \
  --env PYTHONDONTWRITEBYTECODE=1 \
  --env PIP_ROOT_USER_ACTION=ignore \
  --env PIP_DISABLE_PIP_VERSION_CHECK=1 \
  --workdir /component \
  "$IMAGE" \
  bash -c '
    set -euo pipefail
    python -m venv /scratch/venv
    /scratch/venv/bin/pip install --quiet --requirement tests/requirements-test.txt
    /scratch/venv/bin/python -m pytest tests -p no:cacheprovider -q "$@"
  ' bash "$@"
