#!/bin/bash
set -euo pipefail
: "${RIG_PUBKEY:?RIG_PUBKEY required}"
: "${RIG_ROLE:=lab}"
ssh-keygen -A >/dev/null
install -d -m 700 -o ops -g ops /home/ops/.ssh
printf '%s\n' "$RIG_PUBKEY" > /home/ops/.ssh/authorized_keys
chown ops:ops /home/ops/.ssh/authorized_keys; chmod 600 /home/ops/.ssh/authorized_keys
/usr/local/bin/seed.sh "$RIG_ROLE"
mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e
