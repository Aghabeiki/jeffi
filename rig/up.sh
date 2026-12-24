#!/usr/bin/env bash
# Start the throwaway SSH test hosts and write rig/.state/rig-seed.json: the rig hosts, their ports and keys, for the
# tests ONLY (they seed a test daemon's hosts database from it; the server itself never reads this file).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
state="$here/.state"
key="$state/id_ed25519"
image="jeffi-rig-sshd:latest"
mkdir -p "$state"; chmod 700 "$state"

if [[ ! -f "$key" ]]; then
  ssh-keygen -q -t ed25519 -N '' -C jeffi-rig -f "$key"
fi

docker build -q -t "$image" "$here/image" >/dev/null

# name role port
rigs=("jeffi-rig-lab lab 22201" "jeffi-rig-prod prod 22202")
for spec in "${rigs[@]}"; do
  read -r name role port <<<"$spec"
  if [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)" == "true" ]]; then
    echo "$name already running on 127.0.0.1:$port"
    continue
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --hostname "$name" --restart unless-stopped \
    -p "127.0.0.1:$port:22" \
    -e "RIG_ROLE=$role" -e "RIG_PUBKEY=$(cat "$key.pub")" \
    "$image" >/dev/null
  echo "started $name on 127.0.0.1:$port"
done

# wait for sshd to answer on both ports
for spec in "${rigs[@]}"; do
  read -r name _ port <<<"$spec"
  for _ in $(seq 1 50); do
    if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && \
       head -c 4 </dev/tcp/127.0.0.1/"$port" 2>/dev/null | grep -q SSH; then break; fi
    sleep 0.2
  done
done

# The privileged identity for vault tests: user `admin` with its own key (the vault holds it in tests; the server loads it
# into its ssh-agent). `admin` alone may write /srv/admin; `ops` (the observer) can only read it. Idempotent, applied
# with docker exec so already-running containers get it without being recreated.
admin_key="$state/admin_ed25519"
if [[ ! -f "$admin_key" ]]; then
  ssh-keygen -q -t ed25519 -N '' -C jeffi-rig-admin -f "$admin_key"
fi
for spec in "${rigs[@]}"; do
  read -r name _ _ <<<"$spec"
  docker exec -u root -e "ADMIN_PUBKEY=$(cat "$admin_key.pub")" "$name" bash -c '
    set -e
    if ! id admin >/dev/null 2>&1; then
      adduser -D -s /bin/bash admin >/dev/null
      echo "admin:$(head -c 32 /dev/urandom | base64)" | chpasswd >/dev/null 2>&1
    fi
    install -d -m 700 -o admin -g admin /home/admin/.ssh
    printf "%s\n" "$ADMIN_PUBKEY" > /home/admin/.ssh/authorized_keys
    chown admin:admin /home/admin/.ssh/authorized_keys; chmod 600 /home/admin/.ssh/authorized_keys
    install -d -m 755 -o admin -g admin /srv/admin
    changed=
    if ! grep -q "^AllowUsers ops admin$" /etc/ssh/sshd_config.d/rig.conf || grep -q "^AuthorizedKeysFile /home/ops" /etc/ssh/sshd_config.d/rig.conf; then
      sed -i -e "s/^AllowUsers ops$/AllowUsers ops admin/" -e "s#^AuthorizedKeysFile /home/ops/.ssh/authorized_keys#AuthorizedKeysFile .ssh/authorized_keys#" /etc/ssh/sshd_config.d/rig.conf
      changed=1
    fi
    # OpenSSH >= 9.8 penalises sources that connect without authenticating (every ssh-keyscan in the tests does),
    # then drops all their connections for a while. A throwaway test rig does not want that.
    if ! grep -q "^PerSourcePenalties no$" /etc/ssh/sshd_config.d/rig.conf; then
      echo "PerSourcePenalties no" >> /etc/ssh/sshd_config.d/rig.conf
      changed=1
    fi
    if [ -n "$changed" ]; then kill -HUP 1; fi
  '
done
for spec in "${rigs[@]}"; do
  read -r name _ port <<<"$spec"
  for _ in $(seq 1 50); do
    if head -c 4 </dev/tcp/127.0.0.1/"$port" 2>/dev/null | grep -q SSH; then break; fi
    sleep 0.2
  done
done

# The test seed: both rig hosts (user ops, the server's own key = $key), and the rig's admin key (vault item `rig-admin` in
# the vault tests, the two-tier split: reads as ops, approved writes as admin). Older generated inventories are removed.
rm -f "$state/hosts.yaml" "$state/hosts-vault.yaml"
cat > "$state/rig-seed.json" <<JSON
{
  "key": "$key",
  "adminKey": "$admin_key",
  "hosts": [
    { "name": "rig-lab", "address": "127.0.0.1", "port": 22201, "user": "ops", "tier": "lab", "cwd": "/srv/app", "tags": ["rig"] },
    { "name": "rig-prod", "address": "127.0.0.1", "port": 22202, "user": "ops", "tier": "prod", "cwd": "/srv/app", "tags": ["rig"] }
  ]
}
JSON

echo "$state/rig-seed.json"
echo "export RIG_SEED=$state/rig-seed.json"
