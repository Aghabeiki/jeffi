"""An applet's select input."""
from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "select", AppletSelect, async_add_entities)


class AppletSelect(AppletEntity, SelectEntity):
    @property
    def options(self) -> list[str]:
        return self._data["options"]

    @property
    def current_option(self) -> str:
        return self._data["value"]

    async def async_select_option(self, option: str) -> None:
        await self._set_input(option)
