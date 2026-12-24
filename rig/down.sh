#!/usr/bin/env bash
# Stop and remove the rig containers. Keys are kept unless --purge.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
docker rm -f jeffi-rig-lab jeffi-rig-prod >/dev/null 2>&1 || true
echo "rig containers removed"
if [[ "${1:-}" == "--purge" ]]; then
  docker rmi -f jeffi-rig-sshd:latest >/dev/null 2>&1 || true
  rm -rf "$here/.state"
  echo "purged rig/.state and image"
fi
