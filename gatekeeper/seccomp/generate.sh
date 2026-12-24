#!/bin/sh
# Regenerate src/seccomp-userns.json: Docker's default seccomp profile (moby-default.json, copied from
# https://github.com/moby/profiles/blob/main/seccomp/default.json, Apache-2.0) plus ONE rule that allows clone, unshare
# and chroot without the CAP_SYS_ADMIN / CAP_SYS_CHROOT conditions. That is what Chromium's namespace sandbox needs
# (an unprivileged user namespace, then new pid/net namespaces and a chroot inside it); no capability is added, and
# every other rule of the default profile is unchanged. The gatekeeper embeds the result (include_str!).
set -eu
cd "$(dirname "$0")"
jq -c '.syscalls += [{"names": ["clone", "unshare", "chroot"], "action": "SCMP_ACT_ALLOW",
  "comment": "Jeffi gatekeeper: unprivileged user namespaces for the Chromium sandbox"}]' moby-default.json > ../src/seccomp-userns.json
echo "wrote src/seccomp-userns.json ($(wc -c < ../src/seccomp-userns.json) bytes)"
