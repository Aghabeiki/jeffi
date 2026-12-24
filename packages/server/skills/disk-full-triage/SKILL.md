---
name: disk-full-triage
description: A filesystem is full or nearly full (ENOSPC, "No space left on device", df over 90%, inodes exhausted). Find what grew and free space safely.
---

# Disk full triage

Goal: find which filesystem is full, what filled it, and free space with the least risky action. Everything up to
step 5 is read-only.

## 1. Confirm and scope

```sh
df -hT -x tmpfs -x devtmpfs -x overlay      # space per filesystem
df -i -x tmpfs -x devtmpfs -x overlay       # inodes: 100% IUse with free space = many small files
```

Note the mount point that is over ~90% and its size. If inodes are full, the culprit is file *count* (session files,
mail queue, cache shards), not size.

## 2. Find what is big (stay on one filesystem)

```sh
sudo du -xh --max-depth=2 <mount> 2>/dev/null | sort -rh | head -25
sudo find <mount> -xdev -type f -size +500M -printf '%s\t%TY-%Tm-%Td\t%p\n' 2>/dev/null | sort -rn | head -20
```

Usual suspects: `/var/log` (unrotated logs, journal), `/var/lib/docker` (images, stopped containers, container logs
under `containers/*/*-json.log`), `/var/cache/apt`, core dumps (`/var/crash`, `/var/lib/systemd/coredump`), backups or
database dumps left in home or `/tmp`, application upload or cache directories.

## 3. Space held by deleted files

A file deleted while a process holds it open still uses space and `du` cannot see it:

```sh
sudo lsof -nP +L1 2>/dev/null | awk 'NR==1 || $7 > 100000000' | head -20
```

If big deleted files are held open (often a log a process kept writing), the fix is restarting or signalling that
process (a write that needs approval), not deleting more files.

## 4. Specific checks

```sh
journalctl --disk-usage
docker system df 2>/dev/null
ls -lh /var/lib/docker/containers/*/*-json.log 2>/dev/null | sort -k5 -rh | head
ls -la /etc/logrotate.d/ && sudo logrotate -d /etc/logrotate.conf 2>&1 | tail -20
```

## 5. Free space (propose first; these change the host)

Prefer, in order, and state the expected gain for each:

1. Vacuum the journal: `sudo journalctl --vacuum-size=500M`.
2. Remove rotated and compressed logs older than N days (`*.gz`, `*.1`); never delete the active log file, truncate it
   instead (`sudo truncate -s 0 <file>`) only if the owner agrees.
3. Package caches: `sudo apt-get clean` / `sudo dnf clean all`.
4. Docker: `docker image prune` (dangling only). `docker system prune` is destructive and needs explicit approval.
5. Restart the process that holds deleted files open (step 3).

Never delete database files, anything under `/var/lib/<database>`, or files you cannot explain. On prod, propose
and wait.

## 6. Verify and record

Run `df -h <mount>` again and report before/after. Record the cause and fix (`notes_append` for the host's layout and
what tends to fill up, `incident_record` for the incident). If the growth will recur (missing logrotate, no log size
limit for Docker), recommend the lasting fix.
