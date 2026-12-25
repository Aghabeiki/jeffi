# The server's browser: Chromium driven over the DevTools protocol, one container per conversation.
# Xvfb + a window manager (openbox) + a headful Chromium, shown to the owner through x11vnc (the live
# view, noVNC in the web UI). The server still drives it only over CDP; the screen is for the owner.
#
# Started by the gatekeeper (gatekeeper/src/main.rs, production) or by the server itself (packages/server/src/browser/docker.ts)
# on the browser network (a normal Docker bridge, containers cannot reach each other), a non-root user, all capabilities dropped, no-new-privileges, a read-only root and tmpfs /tmp.
# Its control connections are Unix sockets in /run/jeffi (the session's directory, which only the server also mounts); the pages it opens use the network directly:
#   cdp.sock    the DevTools protocol (Chromium's --remote-debugging-pipe; there is no debugging port at all)
#   vnc.sock    x11vnc (RFB, VNC password from vnc.pass, which the server writes and x11vnc deletes after reading).
#               No TCP listener; the server authenticates and proxies it to the owner's live view (src/browser/vnc.ts).
# Without vnc.pass it runs headless and there is no live view.
# Build: docker/browser/build.sh  (tag jeffi-browser:1)
FROM debian:bookworm-slim

LABEL jeffi.image="browser"
LABEL jeffi.browser.vnc="1"
# The browser talks to the network itself. The server and the gatekeeper refuse an image without this label.
LABEL jeffi.browser.network="open"

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium socat tini fonts-liberation fonts-dejavu-core ca-certificates \
      xvfb x11vnc openbox x11-utils fonts-noto fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* /usr/share/man/* \
 # The image is published: every Debian package keeps its `copyright` file (links to one included).
 && find /usr/share/doc -type f ! -name copyright -delete && find /usr/share/doc -type d -empty -delete \
 && mkdir -p /run/jeffi /files /etc/chromium/policies/managed \
 && chmod 0777 /run/jeffi /files \
 # Xvfb's xkbcomp writes compiled keymaps here; the root is read-only at run time, so point it at tmpfs /tmp.
 && rm -rf /var/lib/xkb && ln -s /tmp /var/lib/xkb

# A minimal window manager config: undecorated, maximized at (0, 0), so Chromium fills the screen without an extra
# X11 titlebar above its own tab bar.
RUN mkdir -p /etc/xdg/openbox && printf '%s\n' \
  '<?xml version="1.0" encoding="UTF-8"?>' \
  '<openbox_config xmlns="http://openbox.org/3.4/rc">' \
  '  <applications><application class="*"><decor>no</decor><maximized>true</maximized></application></applications>' \
  '</openbox_config>' > /etc/xdg/openbox/rc.xml && chmod 0644 /etc/xdg/openbox/rc.xml

COPY entrypoint.sh chromium.sh /
COPY policies.json /etc/chromium/policies/managed/jeffi.json
RUN chmod 0755 /entrypoint.sh /chromium.sh && chmod 0644 /etc/chromium/policies/managed/jeffi.json

# Overridden per container by the server.
ENV WIDTH=1280 HEIGHT=800 LIFETIME_S=14400 HOME=/tmp

ENTRYPOINT ["tini", "--", "/entrypoint.sh"]
