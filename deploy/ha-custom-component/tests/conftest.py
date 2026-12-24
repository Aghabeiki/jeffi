"""Shared fixtures: the add-on's HTTP contract (packages/server/src/ha/integration.ts, packages/server/src/ha/assist.ts,
packages/server/src/applets/ha-http.ts)."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Callable
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import (
    AiohttpClientMocker,
    AiohttpClientMockResponse,
)

from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from custom_components.jeffi.applets import Applets
from custom_components.jeffi.const import DOMAIN

URL = "http://addon.test:7424"
TOKEN = "integration-token"


@pytest.fixture(autouse=True)
def _enable_custom_integrations(enable_custom_integrations: None) -> None:
    """Let HA load custom_components/ from this repo."""


@pytest.fixture(autouse=True)
async def _core_integration(hass: HomeAssistant) -> None:
    """The conversation dependency reads `homeassistant.exposed_entities`, which the core integration sets up."""
    assert await async_setup_component(hass, "homeassistant", {})


@pytest.fixture
def entry() -> MockConfigEntry:
    return MockConfigEntry(domain=DOMAIN, data={CONF_URL: URL, CONF_TOKEN: TOKEN}, unique_id=URL)


async def setup(hass: HomeAssistant, entry: MockConfigEntry) -> None:
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


async def until(condition: Callable[[], bool]) -> None:
    for _ in range(1000):
        if condition():
            return
        await asyncio.sleep(0)
    raise AssertionError("it did not happen")


class AddOn:
    """The applet routes: a poll with the current revision waits until `publish`."""

    def __init__(self, mock: AiohttpClientMocker) -> None:
        self.applets: list[dict[str, Any]] = []
        self.down = False
        #: The query of every poll, and every POST as (path, body).
        self.polls: list[dict[str, str]] = []
        self.posts: list[tuple[str, Any]] = []
        #: The answer to each POST and result read.
        self.answer: tuple[int, dict[str, Any]] = (200, {"ok": True})
        self._revision = 0
        self._runs: list[dict[str, Any]] = []
        self._changed = asyncio.Event()
        mock.get(f"{URL}/api/ha/applets", side_effect=self._poll)
        mock.post(re.compile(rf"{URL}/api/ha/applets/"), side_effect=self._post)
        mock.get(re.compile(rf"{URL}/api/ha/applet-runs/"), side_effect=self._result)

    @property
    def revision(self) -> str:
        return f"r{self._revision}"

    def change(self, applets: list[dict[str, Any]], runs: tuple = ()) -> None:
        self.applets, self._runs = applets, list(runs)
        self._revision += 1
        self._changed.set()

    async def publish(self, hass: HomeAssistant, applets: list[dict[str, Any]], runs: tuple = ()) -> None:
        """Change the state, and wait until the component has taken it."""
        self.change(applets, runs)
        await self.taken(hass)

    async def taken(self, hass: HomeAssistant) -> None:
        await until(lambda: bool(self.polls) and self.polls[-1].get("since") == self.revision)
        await hass.async_block_till_done()

    def go(self, down: bool) -> None:
        self.down = down
        self._changed.set()

    async def _poll(self, method, url, data) -> AiohttpClientMockResponse:
        query = dict(url.query)
        self.polls.append(query)
        if not self.down and query.get("since") == self.revision and "now" not in query:
            self._changed.clear()
            await self._changed.wait()
        if self.down:
            return AiohttpClientMockResponse(method, url, status=503, json={"error": "off"})
        if query.get("since") == self.revision:
            return AiohttpClientMockResponse(method, url, json={"revision": self.revision, "unchanged": True})
        runs, self._runs = (self._runs if "since" in query else []), []
        body = {"revision": self.revision, "applets": self.applets, "runs": runs}
        return AiohttpClientMockResponse(method, url, json=body)

    async def _post(self, method, url, data) -> AiohttpClientMockResponse:
        self.posts.append((url.path, data))
        return AiohttpClientMockResponse(method, url, status=self.answer[0], json=self.answer[1])

    async def _result(self, method, url, data) -> AiohttpClientMockResponse:
        self.posts.append((url.path, None))
        return AiohttpClientMockResponse(method, url, status=self.answer[0], json=self.answer[1])


@pytest.fixture(autouse=True)
def addon(aioclient_mock: AiohttpClientMocker) -> AddOn:
    return AddOn(aioclient_mock)


@pytest.fixture(autouse=True)
def delays(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The pauses between polls, which take no time here."""
    seen: list[float] = []

    async def pause(seconds: float) -> None:
        seen.append(seconds)
        await asyncio.sleep(0)

    monkeypatch.setattr(Applets, "_sleep", staticmethod(pause))
    return seen
