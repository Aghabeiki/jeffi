#!/bin/sh
# Copy the Home Assistant OS add-on definition (jeffi/) to /addons/jeffi/ on a Home Assistant host over
# SSH, as a local add-on. Usage: scripts/install-ha-local.sh <ssh-target>   (e.g. user@homeassistant.local)
set -eu

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
	echo "usage: $0 <ssh-target>   (e.g. user@homeassistant.local)" >&2
	exit 2
fi
TARGET="$1"
cd "$(dirname "$0")/../jeffi"

tar -cf - config.yaml DOCS.md icon.png logo.png | ssh -- "$TARGET" 'mkdir -p /addons/jeffi && tar -xf - -C /addons/jeffi'
echo "copied to $TARGET:/addons/jeffi/ - in Home Assistant: Add-on Store, menu, Check for updates, then install Jeffi from Local add-ons"
