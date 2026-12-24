#!/bin/sh
# Build the gatekeeper as one statically linked executable (musl), reproducibly from Cargo.lock.
#   gatekeeper/build.sh             -> target/<arch>-unknown-linux-musl/release/gatekeeper
#                                      (needs: rustup target add <arch>-unknown-linux-musl; ARCH=aarch64 cross-compiles)
#   gatekeeper/build.sh image [tag] -> the FROM-scratch image (gatekeeper/Dockerfile; default tag jeffi-gatekeeper:1)
set -eu
cd "$(dirname "$0")"
if [ "${1:-}" = "image" ]; then
  TAG="${2:-jeffi-gatekeeper:1}"
  docker build -t "$TAG" .
  docker image inspect "$TAG" --format "built $TAG: {{.Size}} bytes"
  exit 0
fi
TARGET="${ARCH:-$(uname -m)}-unknown-linux-musl"
CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld cargo build --release --locked --target "$TARGET"
BIN="target/$TARGET/release/gatekeeper"
file "$BIN" 2>/dev/null || true
echo "built $BIN: $(wc -c < "$BIN") bytes"
