#!/bin/sh
# Build the server's browser image. The server's own image (the repo Dockerfile) never contains a browser.
# Usage: docker/browser/build.sh [tag]   (default jeffi-browser:1)
set -eu
cd "$(dirname "$0")"
TAG="${1:-jeffi-browser:1}"
docker build -t "$TAG" .
docker image inspect "$TAG" --format "built $TAG: {{.Size}} bytes"
