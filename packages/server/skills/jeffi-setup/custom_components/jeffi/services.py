"""`jeffi.run_applet` and `jeffi.get_applet_result`."""
from __future__ import annotations

import voluptuous as vol

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import (
    HomeAssistant,
    ServiceCall,
    ServiceResponse,
    SupportsResponse,
    callback,
)
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv

from .applets import REQUEST_TIMEOUT, Applets
from .const import DOMAIN

RUN_SCHEMA = vol.Schema(
    {
        # The applet's part of its entity ids; it goes into the address.
        vol.Required("applet"): cv.matches_regex(r"^[a-z0-9_]+$"),
        vol.Optional("input"): dict,
        vol.Optional("wait", default=False): cv.boolean,
        vol.Optional("timeout", default=30): vol.All(vol.Coerce(int), vol.Range(min=1, max=60)),
    }
)
RESULT_SCHEMA = vol.Schema({vol.Required("run_id"): vol.All(vol.Coerce(int), vol.Range(min=1))})


@callback
def _applets(hass: HomeAssistant) -> Applets:
    for entry in hass.config_entries.async_entries(DOMAIN):
        if entry.state is ConfigEntryState.LOADED:
            return entry.runtime_data
    raise ServiceValidationError("Jeffi is not set up")


@callback
def async_register_services(hass: HomeAssistant) -> None:
    async def run_applet(call: ServiceCall) -> ServiceResponse:
        data = dict(call.data)
        applet = data.pop("applet")
        # Longer than the add-on waits for the run.
        timeout = REQUEST_TIMEOUT + (data["timeout"] if data["wait"] else 0)
        answer = await _applets(hass).request(
            "POST", f"/api/ha/applets/{applet}/run", json=data, timeout=timeout
        )
        return answer if call.return_response else None

    async def get_applet_result(call: ServiceCall) -> ServiceResponse:
        return await _applets(hass).request("GET", f"/api/ha/applet-runs/{call.data['run_id']}")

    hass.services.async_register(
        DOMAIN, "run_applet", run_applet, schema=RUN_SCHEMA, supports_response=SupportsResponse.OPTIONAL
    )
    hass.services.async_register(
        DOMAIN, "get_applet_result", get_applet_result, schema=RESULT_SCHEMA, supports_response=SupportsResponse.ONLY
    )
