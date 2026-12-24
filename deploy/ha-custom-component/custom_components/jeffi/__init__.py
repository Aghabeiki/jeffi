"""Jeffi: an Assist conversation agent and the applets, backed by the Jeffi add-on."""
from __future__ import annotations

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

from .applets import Applets
from .const import DOMAIN
from .services import async_register_services

PLATFORMS = [
    Platform.CONVERSATION,
    Platform.SENSOR,
    Platform.BINARY_SENSOR,
    Platform.NUMBER,
    Platform.TEXT,
    Platform.SELECT,
    Platform.BUTTON,
]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    async_register_services(hass)
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    applets = entry.runtime_data = Applets(hass, entry)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    # Not awaited: Assist works whether or not the applets can be read.
    entry.async_create_background_task(hass, applets.poll(), f"{DOMAIN}_applets")
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
