#!/bin/sh
# Runs as an arbitrary non-root uid (the server passes its own with --user), read-only root, on a normal Docker bridge (docker.ts):
# Chromium resolves names and connects like any machine on that network, WebRTC (UDP) included.
# 1. Screen (when the server wrote /run/jeffi/vnc.pass): Xvfb + openbox + a headful Chromium, and x11vnc on the Unix
#    socket /run/jeffi/vnc.sock only (no TCP port), with that password; x11vnc deletes the file after reading it.
#    Without the file (or the binaries) Chromium runs headless, as in image version 1.
# 2. Control: one DevTools connection on /run/jeffi/cdp.sock, piped to Chromium's --remote-debugging-pipe (fd 3/4).
#    When the server disconnects (stop, crash, kill -9) the pipe closes, Chromium exits and so does the container (tini
#    then ends the background X server and x11vnc with it).
# 3. LIFETIME_S caps the container's life even if the server never comes back.
set -eu
# The owner's clock and language, from the server (locale.ts) or the gatekeeper (locale.rs); the defaults when started by hand.
# /etc/localtime stays UTC on the read-only root: TZ is what glibc and Chromium's ICU read.
export TZ="${TZ:-UTC}" BROWSER_LANG="${BROWSER_LANG:-en-US}" LANG=C.UTF-8
mkdir -p /tmp/profile

HEADFUL=0
if [ -s /run/jeffi/vnc.pass ] && command -v Xvfb >/dev/null 2>&1 && command -v x11vnc >/dev/null 2>&1; then
  export DISPLAY=:99
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
  # The screen is the genuine physical monitor resolution; Chromium maximizes to fill it (openbox).
  Xvfb "$DISPLAY" -screen 0 "${WIDTH}x${HEIGHT}x24" -nolisten tcp -nolisten local -noreset >/tmp/xvfb.log 2>&1 &
  for _ in $(seq 1 50); do
    xdpyinfo -display "$DISPLAY" >/dev/null 2>&1 && HEADFUL=1 && break
    sleep 0.1
  done
  if [ "$HEADFUL" = 1 ]; then
    # A window manager (undecorated, maximized via /etc/xdg/openbox/rc.xml): Chromium fills the screen at (0, 0).
    # HOME is /tmp (tmpfs), where openbox keeps its runtime state.
    openbox >/dev/null 2>&1 &
    # -rfbport 0 -rfbportv6 -1 -noipv6: no TCP listener at all (IPv4 or IPv6). -unixsock: the session directory, which only the server also mounts.
    # rm: makes x11vnc delete the password file once read. Never started without a password.
    x11vnc -display "$DISPLAY" -rfbport 0 -rfbportv6 -1 -noipv6 -unixsock /run/jeffi/vnc.sock -passwdfile rm:/run/jeffi/vnc.pass \
      -forever -shared -norc -nolookup -noxdamage -nowf -noxrecord -quiet -bg -o /tmp/x11vnc.log >/dev/null 2>&1 \
      || echo "x11vnc did not start; the live view is unavailable (the browser keeps running)" >&2
  else
    echo "Xvfb did not start; running headless" >&2
    unset DISPLAY
  fi
fi
rm -f /run/jeffi/vnc.pass
export HEADFUL

exec timeout -s KILL "${LIFETIME_S}" socat UNIX-LISTEN:/run/jeffi/cdp.sock,mode=0600,unlink-early EXEC:/chromium.sh,fdin=3,fdout=4,nofork
