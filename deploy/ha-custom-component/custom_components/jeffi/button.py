"""An applet's button."""
from __future__ import annotations

from homeassistant.components.button import ButtonEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "button", AppletButton, async_add_entities)


class AppletButton(AppletEntity, ButtonEntity):
    async def async_press(self) -> None:
        await self._send("press", {"key": self._data["key"]})
