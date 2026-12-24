# rig: throwaway SSH test hosts

Two Alpine sshd containers (`jeffi-rig-lab` on 127.0.0.1:22201, `jeffi-rig-prod` on 127.0.0.1:22202), user `ops`, key auth only, with a fake app in `/srv/app` (config, logs).

    rig/up.sh            # build, start, write rig/.state/rig-seed.json, print `export RIG_SEED=...`
    rig/down.sh          # remove containers (keep keys)
    rig/down.sh --purge  # also delete rig/.state and the image

For vault tests, `up.sh` also adds a second user, `admin` (its own key `rig/.state/admin_ed25519`; only `admin` can write `/srv/admin`, `ops` can read it), applied with `docker exec` so running containers get it too.

`rig-seed.json` is for the tests only: they seed a test daemon's hosts database from it (the server's own SSH key is set to the rig's `ops` key; vault tests add `identity: vault:rig-admin` with privileged user `admin`). The server never reads it: real hosts are added in Settings → Hosts.

Both scripts are idempotent. The keypair lives in `rig/.state/` (git-ignored). Host keys are regenerated whenever a container is recreated, so use a throwaway known_hosts file. Nothing here touches `~/.ssh`.
