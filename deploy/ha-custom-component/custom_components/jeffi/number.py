"""An applet's number input."""
from __future__ import annotations

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "number", AppletNumber, async_add_entities)


class AppletNumber(AppletEntity, NumberEntity):
    # An applet says no range; Home Assistant would otherwise allow 0 to 100 only.
    _attr_native_min_value = -1_000_000_000
    _attr_native_max_value = 1_000_000_000
    _attr_native_step = 0.001
    _attr_mode = NumberMode.BOX

    @property
    def native_value(self) -> float:
        return self._data["value"]

    @property
    def native_unit_of_measurement(self) -> str | None:
        return self._data.get("unit")

    async def async_set_native_value(self, value: float) -> None:
        await self._set_input(value)
