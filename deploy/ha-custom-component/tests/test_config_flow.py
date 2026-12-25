"""The config flow, against the add-on's /api/health and /api/ha/ping."""
from __future__ import annotations

import aiohttp
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from homeassistant import config_entries, data_entry_flow
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant

from custom_components.jeffi.const import DOMAIN

from .conftest import TOKEN, URL

USER_INPUT = {CONF_URL: URL, CONF_TOKEN: TOKEN}


async def submit(hass: HomeAssistant, user_input: dict | None = None) -> data_entry_flow.FlowResult:
    flow = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    if flow["type"] is data_entry_flow.FlowResultType.ABORT:
        return flow
    assert flow["type"] is data_entry_flow.FlowResultType.FORM
    return await hass.config_entries.flow.async_configure(flow["flow_id"], user_input or USER_INPUT)


def add_on(mock: AiohttpClientMocker, version: str = "1.1.0", ping_status: int = 200) -> None:
    mock.get(f"{URL}/api/health", json={"ok": True, "version": version})
    mock.get(f"{URL}/api/ha/ping", status=ping_status, json={"ok": True})


async def test_ok(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock)
    result = await submit(hass, {CONF_URL: f"{URL}/ ", CONF_TOKEN: f" {TOKEN} "})
    assert result["type"] is data_entry_flow.FlowResultType.CREATE_ENTRY
    assert result["title"] == "Jeffi"
    assert result["data"] == USER_INPUT
    assert aioclient_mock.mock_calls[-1][3]["Authorization"] == f"Bearer {TOKEN}"


async def test_wrong_token(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock, ping_status=401)
    result = await submit(hass)
    assert result["type"] is data_entry_flow.FlowResultType.FORM
    assert result["errors"] == {"base": "invalid_auth"}


async def test_ha_disabled(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock, ping_status=503)
    assert (await submit(hass))["errors"] == {"base": "ha_disabled"}


async def test_version_mismatch(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock, version="1.0.0")
    assert (await submit(hass))["errors"] == {"base": "version_mismatch"}


async def test_missing_ping_endpoint_is_a_version_mismatch(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock, ping_status=404)
    assert (await submit(hass))["errors"] == {"base": "version_mismatch"}


async def test_cannot_connect(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(f"{URL}/api/health", exc=aiohttp.ClientConnectionError())
    assert (await submit(hass))["errors"] == {"base": "cannot_connect"}


async def test_unexpected_status_is_cannot_connect(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    add_on(aioclient_mock, ping_status=500)
    assert (await submit(hass))["errors"] == {"base": "cannot_connect"}


async def test_invalid_url(hass: HomeAssistant) -> None:
    result = await submit(hass, {CONF_URL: "addon.test:7424", CONF_TOKEN: TOKEN})
    assert result["errors"] == {"base": "invalid_url"}


async def test_second_entry_is_refused(hass: HomeAssistant) -> None:
    MockConfigEntry(domain=DOMAIN, data=USER_INPUT, unique_id=URL).add_to_hass(hass)
    result = await submit(hass)
    assert result["type"] is data_entry_flow.FlowResultType.ABORT
    assert result["reason"] == "single_instance_allowed"
