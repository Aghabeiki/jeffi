# SSH front for a gatekeeper on another Docker host: the server's key may run only gk-shell's fixed commands
# (packages/server/src/browser/remote-backend.ts). No Docker socket here; deploy/remote-browser/docker-compose.yml.
FROM alpine:3.21
RUN apk add --no-cache openssh-server socat \
 && addgroup -g 1000 gatekeeper \
 && adduser -D -u 1000 -G gatekeeper -h /home/gatekeeper -s /bin/sh gatekeeper \
 && sed -i 's/^gatekeeper:!:/gatekeeper:*:/' /etc/shadow
COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh /entrypoint.sh
COPY gk-shell /usr/local/bin/gk-shell
RUN chmod 0755 /entrypoint.sh /usr/local/bin/gk-shell
EXPOSE 2222
ENTRYPOINT ["/entrypoint.sh"]
