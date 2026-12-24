"""An applet's text input."""
from __future__ import annotations

from homeassistant.components.text import TextEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "text", AppletText, async_add_entities)


class AppletText(AppletEntity, TextEntity):
    _attr_native_max = 255

    @property
    def native_value(self) -> str:
        return self._data["value"]

    async def async_set_value(self, value: str) -> None:
        await self._set_input(value)
