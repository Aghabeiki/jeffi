"""The applets of the Jeffi add-on: what it says they are, kept current by a long poll, and what is asked of them.

The server side is packages/server/src/applets/ha-http.ts. One applet is one device; its entity ids are the server's.
"""
from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable
from typing import Any

import aiohttp
from yarl import URL

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import CALLBACK_TYPE, HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

EVENT_FINISHED = "jeffi_applet_finished"
# The add-on holds a poll for up to 25 s.
POLL_TIMEOUT = 35
REQUEST_TIMEOUT = 15
RETRY_FIRST = 1
RETRY_MAX = 60
#: The wait after each answer taken, before the next poll.
TAKEN_PAUSE = 0.25


def device_name(name: str) -> str:
    return f"Jeffi · {name}"


def why_not_reached(err: Exception, address: str) -> str:
    if isinstance(err, aiohttp.ClientSSLError):
        return "no secure connection"
    if isinstance(err, aiohttp.ClientConnectorDNSError):
        return "the name was not found"
    if isinstance(err, aiohttp.ClientConnectorError) and isinstance(err.os_error, ConnectionRefusedError):
        return "connection refused"
    # aiohttp puts the whole address into some of its texts, with whatever is in it.
    return re.sub(r"\S+://\S+", address, str(err))[:100]


class Applets:
    """What the add-on last said, and the calls to it."""

    _sleep = staticmethod(asyncio.sleep)

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.connected = False
        #: By entity id: the applet's slug and name, and the entity as the add-on describes it.
        self.entities: dict[str, tuple[str, str, dict[str, Any]]] = {}
        self._revision: str | None = None
        self._listeners: list[Callable[[], None]] = []

    @callback
    def listen(self, listener: Callable[[], None]) -> CALLBACK_TYPE:
        self._listeners.append(listener)
        return lambda: self._listeners.remove(listener)

    async def request(
        self, method: str, path: str, *, timeout: float = REQUEST_TIMEOUT, **kwargs: Any
    ) -> dict[str, Any]:
        """One call to the add-on; what it refuses, and not reaching it, raise with a text for the person."""
        # Scheme, host and port only: what is shown and logged.
        address = URL(self.entry.data[CONF_URL]).origin()
        try:
            async with async_get_clientsession(self.hass).request(
                method,
                f"{self.entry.data[CONF_URL]}{path}",
                headers={"Authorization": f"Bearer {self.entry.data[CONF_TOKEN]}"},
                timeout=aiohttp.ClientTimeout(total=timeout),
                **kwargs,
            ) as response:
                status = response.status
                try:
                    body = await response.json(content_type=None)
                except ValueError as err:
                    raise HomeAssistantError(
                        f"The answer from {address} could not be read; something else may be answering at this address"
                    ) from err
        except TimeoutError as err:
            raise HomeAssistantError(f"Jeffi at {address} did not answer within {timeout:g} seconds") from err
        except (aiohttp.ClientError, ValueError) as err:
            reason = why_not_reached(err, str(address))
            raise HomeAssistantError(f"Jeffi could not be reached at {address}: {reason}") from err
        if status != 200 or not isinstance(body, dict):
            error = body.get("error") if isinstance(body, dict) else None
            run = body.get("run_id") if isinstance(body, dict) else None
            text = error or f"Jeffi answered with status {status}"
            raise HomeAssistantError(text if run is None else f"{text} (run {run})")
        return body

    async def poll(self) -> None:
        """Follow the add-on until cancelled; while it cannot be reached, try ever less often."""
        retry = RETRY_FIRST
        lost = False
        while True:
            params: dict[str, str] = {}
            if self._revision is not None:
                params["since"] = self._revision
            # Nothing may have changed while it was away: do not wait for a change to learn that it is back.
            if not self.connected:
                params["now"] = "1"
            try:
                body = await self.request("GET", "/api/ha/applets", params=params, timeout=POLL_TIMEOUT)
                self._take(body)
            except Exception as err:  # noqa: BLE001 - whatever it was, the loop must go on
                if not lost:
                    _LOGGER.warning("The applets of Jeffi are unavailable: %s", err)
                    lost = True
                if self.connected:
                    self.connected = False
                    self._tell()
                await self._sleep(retry)
                retry = min(retry * 2, RETRY_MAX)
                continue
            if lost:
                _LOGGER.info("The applets of Jeffi are available again")
            retry, lost = RETRY_FIRST, False
            # What changes meanwhile comes in one answer: a sensor written in a loop does not flood Home Assistant.
            await self._sleep(TAKEN_PAUSE)

    @callback
    def _take(self, body: dict[str, Any]) -> None:
        unchanged = body.get("unchanged", False)
        if not unchanged:
            self.entities = {
                entity["id"]: (applet["slug"], applet["name"], entity)
                for applet in body["applets"]
                for entity in applet["entities"]
            }
            self._remove_gone()
        self._revision = body["revision"]
        if not unchanged or not self.connected:
            self.connected = True
            self._tell()
        # After the states, so that an automation on the event reads the new ones.
        for run in body.get("runs", []):
            self.hass.bus.async_fire(EVENT_FINISHED, run)

    @callback
    def _remove_gone(self) -> None:
        """Remove what the add-on no longer has, also what went while Home Assistant was not looking."""
        entities = er.async_get(self.hass)
        for entry in er.async_entries_for_config_entry(entities, self.entry.entry_id):
            # The conversation agent is the one entity that is no applet's.
            if entry.domain != "conversation" and entry.unique_id not in self.entities:
                entities.async_remove(entry.entity_id)
        names = {slug: name for slug, name, _ in self.entities.values()}
        devices = dr.async_get(self.hass)
        for device in dr.async_entries_for_config_entry(devices, self.entry.entry_id):
            slug = next((key for domain, key in device.identifiers if domain == DOMAIN), None)
            if slug not in names:
                devices.async_remove_device(device.id)
            elif device.name != device_name(names[slug]):
                devices.async_update_device(device.id, name=device_name(names[slug]))

    @callback
    def _tell(self) -> None:
        for listener in list(self._listeners):
            listener()
