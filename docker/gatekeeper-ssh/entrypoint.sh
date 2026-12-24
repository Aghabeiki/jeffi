#!/bin/sh
set -eu

KEY_FILE="${AUTHORIZED_KEY_FILE:-/run/secrets/gatekeeper_authorized_key}"
KEY="${AUTHORIZED_KEY:-}"
if [ -z "$KEY" ] && [ -f "$KEY_FILE" ]; then
	KEY="$(tr -d '\r' < "$KEY_FILE" | head -n 1)"
fi

if [ -z "$KEY" ] || ! printf '%s' "$KEY" | grep -Eq '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+'; then
	echo "[gatekeeper-ssh] AUTHORIZED_KEY (or $KEY_FILE) must hold one OpenSSH public key (ssh-ed25519, ssh-rsa or ecdsa-sha2-nistp*)" >&2
	exit 1
fi

mkdir -p /run/sshd /etc/ssh/keys
# Docker Swarm mounts `type: tmpfs` at 1777; OpenSSH refuses chroot /run/sshd unless owned by root:root and mode 0755.
chown root:root /run/sshd && chmod 0755 /run/sshd
printf '%s\n' "$KEY" > /run/sshd/authorized_keys
chown root:root /run/sshd/authorized_keys && chmod 0644 /run/sshd/authorized_keys

if [ ! -f /etc/ssh/keys/ssh_host_ed25519_key ]; then
	ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/keys/ssh_host_ed25519_key
fi
chmod 0600 /etc/ssh/keys/ssh_host_ed25519_key
echo "[gatekeeper-ssh] host-key: $(awk '{print $1, $2}' /etc/ssh/keys/ssh_host_ed25519_key.pub)"

if [ -d /sessions ]; then
	chown 1000:1000 /sessions 2>/dev/null || true
fi

exec /usr/sbin/sshd -D -e -f /etc/ssh/sshd_config
