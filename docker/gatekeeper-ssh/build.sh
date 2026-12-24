#!/bin/sh
set -eu
TAG="${1:-jeffi-gatekeeper-ssh:1}"
cd "$(dirname "$0")"
docker build -t "$TAG" .
