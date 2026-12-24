#!/bin/bash
# Seed fake app content for the given role (lab|prod).
set -euo pipefail
role="$1"
cat > /srv/app/config/app.conf <<CONF
# demo-app configuration (${role})
listen = 0.0.0.0:8080
environment = ${role}
database_url = postgres://app@db.internal:5432/app
workers = 4
log_level = info
CONF
cat > /srv/app/logs/app.log <<LOG
2026-01-05T09:00:01Z INFO  demo-app starting (${role})
2026-01-05T09:00:02Z INFO  connected to db.internal:5432
2026-01-05T09:14:37Z WARN  slow query took 1840ms: SELECT * FROM orders WHERE status = 'pending'
2026-01-05T09:31:12Z ERROR upstream payments-api timed out after 5000ms
2026-01-05T09:31:13Z INFO  retrying request id=7f3a (attempt 2/3)
2026-01-05T09:31:15Z INFO  request id=7f3a succeeded
LOG
echo "demo-app ${role}" > /srv/app/README.txt
chown -R ops:ops /srv/app
