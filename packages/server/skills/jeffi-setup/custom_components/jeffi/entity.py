"""What every entity of an applet shares, and how a platform follows the applets."""
from __future__ import annotations

from typing import Any

from homeassistant.core import callback
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import Entity
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .applets import Applets, device_name
from .const import DOMAIN


class AppletEntity(Entity):
    _attr_has_entity_name = True
    _attr_should_poll = False

    def __init__(self, applets: Applets, entity_id: str) -> None:
        slug, applet_name, data = applets.entities[entity_id]
        self._applets = applets
        self._server_id = entity_id
        self._data = data
        # The add-on's id, for good: it stays the same over the applet's versions.
        self.entity_id = entity_id
        self._attr_unique_id = entity_id
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, slug)}, name=device_name(applet_name), manufacturer="Jeffi"
        )

    @property
    def available(self) -> bool:
        return self._applets.connected

    @property
    def name(self) -> str:
        return self._data["name"]

    @property
    def extra_state_attributes(self) -> dict[str, Any] | None:
        return self._data.get("attributes")

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self._applets.listen(self._follow))
        self._follow()

    @callback
    def _follow(self) -> None:
        # One that is gone is being removed.
        if (found := self._applets.entities.get(self._server_id)) is not None:
            self._data = found[2]
            self.async_write_ha_state()

    async def _send(self, action: str, body: dict[str, Any]) -> None:
        slug = self._applets.entities[self._server_id][0]
        await self._applets.request("POST", f"/api/ha/applets/{slug}/{action}", json=body)

    async def _set_input(self, value: float | str) -> None:
        await self._send("input", {"key": self._data["key"], "value": value})


@callback
def follow_applets(
    applets: Applets, kind: str, entity_class: type[AppletEntity], async_add_entities: AddEntitiesCallback
) -> None:
    """Add this platform's entities as they appear."""
    known: set[str] = set()

    @callback
    def add_new() -> None:
        present = {key for key, (_, _, data) in applets.entities.items() if data["kind"] == kind}
        new = present - known
        known.intersection_update(present)
        known.update(new)
        if new:
            async_add_entities([entity_class(applets, key) for key in sorted(new)])

    applets.entry.async_on_unload(applets.listen(add_new))
    add_new()
