"""What an applet exposes as on or off, and its problem sensor."""
from __future__ import annotations

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import AppletEntity, follow_applets


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    follow_applets(entry.runtime_data, "binary_sensor", AppletBinarySensor, async_add_entities)


class AppletBinarySensor(AppletEntity, BinarySensorEntity):
    @property
    def device_class(self) -> BinarySensorDeviceClass | None:
        # The add-on lets no declared sensor use this key.
        return BinarySensorDeviceClass.PROBLEM if self._data["key"] == "problem" else None

    @property
    def is_on(self) -> bool | None:
        return self._data["value"]
