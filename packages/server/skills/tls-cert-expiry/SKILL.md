---
name: tls-cert-expiry
description: Check TLS certificates for expiry (served endpoints and certificate files on hosts), find the renewal mechanism, and report or fix certificates that expire soon.
---

# TLS certificate expiry check

Read-only unless a renewal is needed. Report every certificate with its subject, names (SAN), issuer, expiry date and
days left. Thresholds: under 14 days is urgent, under 30 days is a warning.

## 1. What is served (run on the host; do not fetch internal endpoints from the web tools)

```sh
echo | openssl s_client -connect 127.0.0.1:443 -servername <name> 2>/dev/null \
  | openssl x509 -noout -subject -issuer -enddate -ext subjectAltName
```

Repeat for each virtual host name (`-servername` matters: SNI picks the certificate) and other TLS ports (8443, 993,
465, 5432 with `-starttls postgres`, 25/587 with `-starttls smtp`).

## 2. Certificate files on disk

```sh
sudo find /etc/letsencrypt/live /etc/ssl /etc/nginx /etc/haproxy /etc/pki -xdev \( -name '*.pem' -o -name '*.crt' \) 2>/dev/null \
  | while read -r f; do printf '%s\t' "$f"; sudo openssl x509 -noout -enddate -subject -in "$f" 2>/dev/null | tr '\n' ' '; echo; done
sudo openssl x509 -checkend $((30*86400)) -noout -in <file> && echo "valid for 30+ days" || echo "EXPIRES WITHIN 30 DAYS"
```

Never print private keys (`*.key`, `privkey.pem`): read only certificates.

A file that is newer than the served certificate means the service was not reloaded after a renewal.

## 3. How does it renew?

```sh
systemctl list-timers --all --no-pager | grep -iE 'certbot|acme|lego|cert' 
sudo certbot certificates 2>/dev/null
ls /etc/cron.d/ | grep -iE 'cert|acme'; sudo crontab -l 2>/dev/null | grep -iE 'cert|acme'
journalctl -u certbot -n 50 --no-pager 2>/dev/null
```

Typical failures: the timer is disabled, the HTTP-01 challenge is blocked (port 80 closed, a redirect, a proxy in
front), DNS credentials expired, or the renewal worked but no deploy hook reloads the service.

## 4. Fix (changes the host: propose first)

- Renewed file but old certificate served: reload the service (`sudo systemctl reload nginx`).
- Renewal due: `sudo certbot renew --cert-name <name> --dry-run` first, then without `--dry-run`, then reload.
- Broken automation: fix the cause found in step 3 and add a deploy hook so the service reloads after renewal.

## 5. Verify and record

Repeat step 1 and confirm the new expiry date is served. Report a table of certificates and days left. Note each
host's certificate paths and renewal mechanism with `notes_append`; log a renewal failure with `incident_record`.
