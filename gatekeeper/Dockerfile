# The gatekeeper: one static binary in an otherwise empty image. Build: gatekeeper/build.sh image
# Cross-compiles on the build machine (no emulation needed): docker buildx build --platform linux/arm64 gatekeeper
# Pinned by digest (the multi-arch index of rust:1-alpine on 2026-12-07) so the build is reproducible; bump deliberately.
FROM --platform=$BUILDPLATFORM rust:1-alpine@sha256:18f976945a72e7862f00f6aa3b3c96e4abb0db4316dbb098498b0eb1b936c915 AS build
ARG TARGETARCH
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
# musl, statically linked; --locked keeps the dependency set to Cargo.lock; rust-lld links either architecture.
RUN case "$TARGETARCH" in amd64) T=x86_64 ;; arm64) T=aarch64 ;; *) echo "unsupported $TARGETARCH" >&2; exit 1 ;; esac \
 && rustup target add "$T-unknown-linux-musl" \
 && CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld \
    cargo build --release --locked --target "$T-unknown-linux-musl" \
 && cp "target/$T-unknown-linux-musl/release/gatekeeper" /gatekeeper

FROM scratch
COPY --from=build /gatekeeper /gatekeeper
# Runs as root only to open /var/run/docker.sock (root:docker 0660); give it the server's gid (user: "0:<gid>") so the
# control socket it creates is group-accessible to the server without any capability. See docs/REFERENCE.md, "The gatekeeper".
ENTRYPOINT ["/gatekeeper"]
