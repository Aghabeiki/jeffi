---
name: service-down-triage
description: A service or site is down, failing health checks, returning 5xx, or crash-looping (systemd unit or Docker container). Establish what is broken, why, and the smallest safe fix.
---

# Service down triage

Work from the outside in, read-only, until you know the cause. Record the timeline as you go.

## 1. Is it down, and since when?

```sh
systemctl status <unit> --no-pager -l              # state, last exit code, recent log lines
systemctl list-units --failed --no-pager
docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.RestartCount}}' 2>/dev/null   # containers: Exited / Restarting
```

From the host itself, check the port and the health endpoint:

```sh
ss -ltnp | grep -E ':(<port>)\b'                      # is anything listening?
curl -sS -o /dev/null -w '%{http_code} %{time_total}s\n' --max-time 5 http://127.0.0.1:<port>/<health>
```

## 2. Why did it stop?

```sh
journalctl -u <unit> -n 200 --no-pager                 # the last start attempts and their errors
journalctl -u <unit> --since "1 hour ago" --no-pager | grep -iE 'error|fatal|panic|killed|oom' | tail -50
docker logs --tail 200 <container> 2>&1
```

Common causes and how they show:

- **OOM kill:** `journalctl -k -n 100 --no-pager | grep -i -E 'out of memory|oom'`, exit code 137, `OOMKilled` in
  `docker inspect`.
- **Config error after a change:** the error names a file and line; check recent changes
  (`ls -lt /etc/<service>/ | head`, `git -C <dir> log -3` when the config is versioned) and validate the config
  (`nginx -t`, `apachectl configtest`, `haproxy -c -f`, `promtool check config`).
- **Dependency down:** database, upstream, DNS, a mount (`findmnt`), a secret file. Test the dependency directly.
- **Disk full:** see the disk-full-triage runbook (`df -h`).
- **Port already in use:** `ss -ltnp` shows another process on the port.
- **Certificate expired:** see the tls-cert-expiry runbook.

## 3. Resources and neighbours

```sh
uptime; free -m; df -h /
dmesg -T 2>/dev/null | tail -30
```

## 4. Fix (changes the host: propose with exact commands)

Make the smallest change that addresses the cause, not just the symptom:

- A transient crash with a healthy config: `sudo systemctl restart <unit>` (or `docker restart <container>`), then
  watch it for a minute.
- A bad config: fix the specific line (keep a backup copy first), validate, then reload rather than restart when the
  service supports it (`systemctl reload nginx`).
- OOM: restarting buys time only; report the memory trend and the limit to the owner.

On prod, propose and wait for the owner.

## 5. Verify and record

Repeat the step 1 checks: unit active, port listening, the health endpoint answering 2xx. Report what failed, why,
what you changed, and how you verified it. Record the incident (`incident_record`) and durable facts about the service
(`notes_append`: unit name, config path, health URL, known failure modes).
