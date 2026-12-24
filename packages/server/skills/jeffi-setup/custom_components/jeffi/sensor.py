"""What an applet exposes as a value."""
from __future__ import annotations

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "sensor", AppletSensor, async_add_entities)


class AppletSensor(AppletEntity, SensorEntity):
    @property
    def native_value(self) -> str | float | None:
        return self._data["value"]
