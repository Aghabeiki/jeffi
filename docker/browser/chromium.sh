#!/bin/sh
# Chromium with the DevTools protocol on fd 3 (in) / fd 4 (out) and no debugging port.
# Chromium's own sandbox needs unprivileged user namespaces, which Docker's default seccomp profile refuses (no
# capabilities, no-new-privileges). The gatekeeper (gatekeeper/) starts this image with Docker's default profile plus
# clone/unshare/chroot allowed and CHROMIUM_SANDBOX=1, so renderers run sandboxed in their own namespaces. The server's
# `direct` backend keeps the default profile, so there --no-sandbox is used and the container alone is the boundary.
# HEADFUL=1 (entrypoint.sh, an X server is up): a normal window filling the screen, for the owner's live view (VNC);
# otherwise headless, as in image version 1.
# A clean desktop fingerprint: no automation flags, --disable-blink-features=AutomationControlled so navigator.webdriver
# is false, and Angle/SwiftShader so WebGL works (not null) without a GPU. --disable-gpu-compositing keeps SwiftShader for
# WebGL only: compositing the page through it cost 50-80 % of a core in the GPU process while the live view was watched
# (stutter under the container's CPU cap); in software it costs about 2 %. Plain --disable-gpu would make WebGL null.
# The owner's clock and language: TZ (entrypoint.sh) is read by Chromium's ICU, BROWSER_LANG gives
# Accept-Language and navigator.languages (the tag, its base language, then English, as a real browser sends). The UI stays
# English: the image has no translations (chromium-l10n is 119 MB), as for a Dutch user running an English Chromium.
# Ubuntu 24.04+ (`kernel.apparmor_restrict_unprivileged_userns=1` under Docker's default AppArmor profile) denies
# unprivileged user namespaces inside containers even when seccomp permits `unshare`; probe once and fall back to the
# outer container boundary (`--no-sandbox`) when the host kernel blocks inner user namespaces.
SANDBOX="--no-sandbox"
if [ "${CHROMIUM_SANDBOX:-0}" = "1" ] && unshare -Ur true >/dev/null 2>&1; then
  SANDBOX=""
fi
if [ "${HEADFUL:-0}" = "1" ]; then
  MODE="--start-maximized --window-position=0,0 --window-size=${WIDTH},${HEIGHT} --disable-session-crashed-bubble --noerrdialogs"
else
  MODE="--headless=new --window-size=${WIDTH},${HEIGHT}"
fi
LANGUAGE_BASE="${BROWSER_LANG%%-*}"
ACCEPT_LANG="$BROWSER_LANG"
[ "$LANGUAGE_BASE" = "$BROWSER_LANG" ] || ACCEPT_LANG="$ACCEPT_LANG,$LANGUAGE_BASE"
[ "$LANGUAGE_BASE" = "en" ] || ACCEPT_LANG="$ACCEPT_LANG,en-US,en"
# shellcheck disable=SC2086
exec chromium $SANDBOX $MODE \
  --remote-debugging-pipe \
  --user-data-dir=/tmp/profile \
  --disable-blink-features=AutomationControlled \
  --disable-dev-shm-usage \
  --use-gl=angle \
  --use-angle=swiftshader \
  --enable-unsafe-swiftshader \
  --disable-gpu-compositing \
  --accept-lang="$ACCEPT_LANG" \
  --no-first-run \
  --no-default-browser-check \
  about:blank 2>/dev/null
