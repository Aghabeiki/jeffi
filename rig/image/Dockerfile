FROM alpine:3.21
RUN apk add --no-cache openssh-server bash coreutils procps util-linux shadow \
 && adduser -D -s /bin/bash ops \
 && echo "ops:$(head -c 32 /dev/urandom | base64)" | chpasswd \
 && mkdir -p /srv/app/logs /srv/app/config /home/ops/.ssh \
 && printf '%s\n' \
    'Port 22' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no' \
    'PermitRootLogin no' 'PubkeyAuthentication yes' 'AllowUsers ops' \
    'AuthorizedKeysFile /home/ops/.ssh/authorized_keys' \
    > /etc/ssh/sshd_config.d/rig.conf
COPY seed.sh entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/seed.sh /usr/local/bin/entrypoint.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
