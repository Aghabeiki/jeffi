"""Names and limits shared by the Jeffi integration."""
from __future__ import annotations

import re

DOMAIN = "jeffi"

# The oldest add-on this integration works with.
MIN_SERVER_VERSION = (1, 0, 0)

_VERSION = re.compile(r"^(\d+)\.(\d+)\.(\d+)")


def server_version_ok(version: object) -> bool:
    """True when the add-on's version, as /api/health reports it, is new enough for this integration."""
    match = _VERSION.match(version) if isinstance(version, str) else None
    return match is not None and tuple(int(part) for part in match.groups()) >= MIN_SERVER_VERSION
