"""Ask for the add-on URL and the integration token, and check that Jeffi answers."""
from __future__ import annotations

from typing import Any

import aiohttp
import voluptuous as vol

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .const import DOMAIN, server_version_ok

PROBE_TIMEOUT = aiohttp.ClientTimeout(total=10)
DEFAULT_URL = "http://homeassistant.local:7424"
ALTERNATIVE_URL = "http://local-jeffi:7420"


class JeffiConfigFlow(ConfigFlow, domain=DOMAIN):
    VERSION = 1

    async def _probe(self, url: str, token: str) -> dict[str, str]:
        """Check the add-on's version, then the token on /api/ha/ping (which works with voice Assist off)."""
        session = async_get_clientsession(self.hass)
        try:
            async with session.get(f"{url}/api/health", timeout=PROBE_TIMEOUT) as response:
                response.raise_for_status()
                health = await response.json()
            if not server_version_ok(health.get("version")):
                return {"base": "version_mismatch"}
            async with session.get(
                f"{url}/api/ha/ping",
                headers={"Authorization": f"Bearer {token}"},
                timeout=PROBE_TIMEOUT,
            ) as probe:
                if probe.status == 401:
                    return {"base": "invalid_auth"}
                if probe.status == 503:
                    return {"base": "ha_disabled"}
                if probe.status == 404:
                    return {"base": "version_mismatch"}
                if probe.status != 200:
                    return {"base": "cannot_connect"}
        except Exception:  # noqa: BLE001 - any failure means "cannot connect"
            return {"base": "cannot_connect"}
        return {}

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            url = user_input[CONF_URL].strip().rstrip("/")
            if not url.startswith(("http://", "https://")):
                errors["base"] = "invalid_url"
            else:
                token = user_input[CONF_TOKEN].strip()
                errors.update(await self._probe(url, token))
                if not errors:
                    await self.async_set_unique_id(url)
                    self._abort_if_unique_id_configured()
                    return self.async_create_entry(
                        title="Jeffi",
                        data={CONF_URL: url, CONF_TOKEN: token},
                    )
        schema = vol.Schema(
            {
                vol.Required(CONF_URL, default=(user_input or {}).get(CONF_URL, DEFAULT_URL)): str,
                vol.Required(CONF_TOKEN): str,
            }
        )
        return self.async_show_form(
            step_id="user",
            data_schema=schema,
            errors=errors,
            description_placeholders={"alternative": ALTERNATIVE_URL},
        )
