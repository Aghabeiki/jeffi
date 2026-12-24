"""Applets as devices and entities, their inputs and buttons, the services and the event."""
from __future__ import annotations

import asyncio
import socket
from typing import Any

import aiohttp
import pytest
from aiohttp.client_reqrep import ConnectionKey
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_capture_events
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr, entity_registry as er

from custom_components.jeffi.applets import Applets
from custom_components.jeffi.const import DOMAIN

from .conftest import TOKEN, URL, AddOn, setup, until


def entity(kind: str, key: str, name: str, value: Any, **more: Any) -> dict[str, Any]:
    return {"id": f"{kind}.applet_bin_day_{key}", "key": key, "kind": kind, "name": name, "value": value, **more}


NEXT = "sensor.applet_bin_day_next"
DUE = "binary_sensor.applet_bin_day_due"
PROBLEM = "binary_sensor.applet_bin_day_problem"
HOURS = "number.applet_bin_day_hours"
NOTE = "text.applet_bin_day_note"
MODE = "select.applet_bin_day_mode"
REFRESH = "button.applet_bin_day_refresh"


def bin_day(*entities: dict[str, Any], name: str = "Bin day", on: bool = True) -> dict[str, Any]:
    return {"slug": "bin_day", "name": name, "on": on, "entities": list(entities)}


FULL = bin_day(
    entity("sensor", "next", "Next bin", "Paper", attributes={"colour": "blue"}),
    entity("binary_sensor", "due", "Due", True),
    entity("binary_sensor", "problem", "Problem", True, attributes={"reason": "boom"}),
    entity("number", "hours", "Reminder hours", 250, unit="h"),
    entity("text", "note", "Note", "hi"),
    entity("select", "mode", "Mode", "a", options=["a", "b"]),
    entity("button", "refresh", "Refresh", None),
)


def ids(hass: HomeAssistant, entry: MockConfigEntry) -> set[str]:
    registered = er.async_entries_for_config_entry(er.async_get(hass), entry.entry_id)
    return {item.entity_id for item in registered if item.domain != "conversation"}


def devices(hass: HomeAssistant, entry: MockConfigEntry) -> list[str]:
    return [device.name for device in dr.async_entries_for_config_entry(dr.async_get(hass), entry.entry_id)]


async def test_an_applet_is_one_device_with_the_servers_entity_ids(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    assert devices(hass, entry) == ["Jeffi · Bin day"]
    assert ids(hass, entry) == {NEXT, DUE, PROBLEM, HOURS, NOTE, MODE, REFRESH}
    assert hass.states.get(NEXT).state == "Paper"
    assert hass.states.get(NEXT).attributes["colour"] == "blue"
    assert hass.states.get(NEXT).attributes["friendly_name"] == "Jeffi · Bin day Next bin"
    assert hass.states.get(DUE).state == "on"
    assert hass.states.get(PROBLEM).attributes["device_class"] == "problem"
    assert hass.states.get(PROBLEM).attributes["reason"] == "boom"
    assert "device_class" not in hass.states.get(DUE).attributes
    assert hass.states.get(HOURS).state == "250"
    assert hass.states.get(HOURS).attributes["unit_of_measurement"] == "h"
    assert hass.states.get(NOTE).state == "hi"
    assert hass.states.get(MODE).attributes["options"] == ["a", "b"]
    assert hass.states.get(REFRESH) is not None


async def test_entities_change_come_and_go_with_the_version(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    version_two = bin_day(
        entity("sensor", "next", "Next collection", "Glass"),
        entity("sensor", "count", "Count", 2),
        name="Bins",
        on=False,
    )
    await addon.publish(hass, [version_two])
    count = "sensor.applet_bin_day_count"
    assert ids(hass, entry) == {NEXT, count}
    assert devices(hass, entry) == ["Jeffi · Bins"]
    assert hass.states.get(NEXT).state == "Glass"
    assert hass.states.get(NEXT).attributes["friendly_name"] == "Jeffi · Bins Next collection"
    assert "colour" not in hass.states.get(NEXT).attributes
    assert hass.states.get(count).state == "2"
    assert hass.states.get(DUE) is None
    # A new name alone renames the device.
    await addon.publish(hass, [bin_day(*version_two["entities"], name="Waste")])
    assert devices(hass, entry) == ["Jeffi · Waste"]
    # One that comes back has the same id.
    await addon.publish(hass, [FULL])
    assert ids(hass, entry) == {NEXT, DUE, PROBLEM, HOURS, NOTE, MODE, REFRESH}
    assert hass.states.get(DUE).state == "on"


async def test_a_deleted_applet_goes_also_when_home_assistant_was_not_looking(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    await addon.publish(hass, [])
    assert ids(hass, entry) == set()
    assert devices(hass, entry) == []
    assert hass.states.get(NEXT) is None

    await addon.publish(hass, [FULL])
    assert await hass.config_entries.async_unload(entry.entry_id)
    addon.applets = []
    addon.polls.clear()
    assert await hass.config_entries.async_setup(entry.entry_id)
    await until(lambda: any("since" in poll for poll in addon.polls))
    await hass.async_block_till_done()
    assert ids(hass, entry) == set()
    assert devices(hass, entry) == []


async def test_inputs_and_button_are_sent_and_a_refusal_is_shown(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    for domain, service, data in (
        ("number", "set_value", {"entity_id": HOURS, "value": 0.5}),
        # Past the 0 to 100 Home Assistant allows a number by default.
        ("number", "set_value", {"entity_id": HOURS, "value": 500}),
        ("text", "set_value", {"entity_id": NOTE, "value": "bye"}),
        ("select", "select_option", {"entity_id": MODE, "option": "b"}),
        ("button", "press", {"entity_id": REFRESH}),
    ):
        await hass.services.async_call(domain, service, data, blocking=True)
    assert addon.posts == [
        ("/api/ha/applets/bin_day/input", {"key": "hours", "value": 0.5}),
        ("/api/ha/applets/bin_day/input", {"key": "hours", "value": 500}),
        ("/api/ha/applets/bin_day/input", {"key": "note", "value": "bye"}),
        ("/api/ha/applets/bin_day/input", {"key": "mode", "value": "b"}),
        ("/api/ha/applets/bin_day/press", {"key": "refresh"}),
    ]
    addon.answer = (409, {"error": "the applet is stopped"})
    with pytest.raises(HomeAssistantError, match="the applet is stopped"):
        await hass.services.async_call("button", "press", {"entity_id": REFRESH}, blocking=True)


async def test_the_services(hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn) -> None:
    await setup(hass, entry)

    async def call(service: str, data: dict[str, Any], response: bool = True):
        return await hass.services.async_call(DOMAIN, service, data, blocking=True, return_response=response)

    addon.answer = (200, {"applet": "bin_day", "run_id": 4, "ok": True, "result": "Paper"})
    asked = {"applet": "bin_day", "input": {"n": 1}, "wait": True, "timeout": 60}
    assert await call("run_applet", asked) == addon.answer[1]
    assert await call("run_applet", {"applet": "bin_day"}, response=False) is None
    assert await call("get_applet_result", {"run_id": 4}) == addon.answer[1]
    assert addon.posts == [
        ("/api/ha/applets/bin_day/run", {"input": {"n": 1}, "wait": True, "timeout": 60}),
        ("/api/ha/applets/bin_day/run", {"wait": False, "timeout": 30}),
        ("/api/ha/applet-runs/4", None),
    ]
    addon.answer = (504, {"error": "no result within 1 s; the run goes on", "run_id": 5})
    with pytest.raises(HomeAssistantError, match=r"the run goes on \(run 5\)"):
        await call("run_applet", {"applet": "bin_day", "wait": True, "timeout": 1})
    # The name goes into the address.
    with pytest.raises(Exception, match="applet"):
        await call("run_applet", {"applet": "../ping"})


async def test_a_finished_run_is_an_event_after_the_states(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    events = async_capture_events(hass, "jeffi_applet_finished")
    states: list[str] = []
    hass.bus.async_listen(
        "jeffi_applet_finished", callback(lambda _: states.append(hass.states.get(NEXT).state))
    )
    run = {"applet": "bin_day", "run_id": 7, "ok": True, "result": "Glass"}
    await addon.publish(hass, [bin_day(entity("sensor", "next", "Next bin", "Glass"))], runs=(run,))
    assert [event.data for event in events] == [run]
    assert states == ["Glass"]


async def test_unreachable_is_unavailable_and_it_recovers_by_itself(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn, delays: list[float]
) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    revision = addon.revision
    delays.clear()
    addon.go(down=True)
    await until(lambda: len(delays) >= 8)
    await hass.async_block_till_done()
    assert delays[:8] == [1, 2, 4, 8, 16, 32, 60, 60]
    assert hass.states.get(NEXT).state == "unavailable"
    addon.polls.clear()
    addon.go(down=False)
    # Nothing changed meanwhile: it is back at once all the same, and goes on from the revision it had.
    await until(lambda: hass.states.get(NEXT).state == "Paper")
    assert addon.polls[0] == {"since": revision, "now": "1"}


async def test_jeffi_unreachable_at_setup_leaves_assist_loaded(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn, delays: list[float]
) -> None:
    addon.down = True
    await setup(hass, entry)
    assert entry.state is ConfigEntryState.LOADED
    assert hass.states.get("conversation.jeffi") is not None
    addon.applets = [FULL]
    addon.go(down=False)
    await until(lambda: hass.states.get(NEXT) is not None)


async def test_unload_ends_the_poll(hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn) -> None:
    await setup(hass, entry)
    await addon.publish(hass, [FULL])
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    polls = len(addon.polls)
    addon.go(down=False)
    for _ in range(20):
        await hass.async_block_till_done()
    assert len(addon.polls) == polls


async def test_a_burst_of_changes_is_few_states_and_the_last_arrives(
    hass: HomeAssistant, entry: MockConfigEntry, addon: AddOn, monkeypatch: pytest.MonkeyPatch
) -> None:
    pauses: list[float] = []
    over = asyncio.Semaphore(0)

    async def pause(seconds: float) -> None:
        pauses.append(seconds)
        await over.acquire()

    def written(value: int) -> list[dict[str, Any]]:
        return [bin_day(entity("sensor", "next", "Next bin", value))]

    monkeypatch.setattr(Applets, "_sleep", staticmethod(pause))
    addon.applets = written(0)
    await setup(hass, entry)
    # The first answer is told at once; then the component waits.
    await until(lambda: hass.states.get(NEXT) is not None and pauses == [0.25])
    changes = async_capture_events(hass, "state_changed")
    for value in range(1, 51):
        addon.change(written(value))
        for _ in range(20):
            await asyncio.sleep(0)
    over.release()
    await until(lambda: hass.states.get(NEXT).state == "50")
    assert [event.data["new_state"].state for event in changes] == ["50"]


async def failure(
    hass: HomeAssistant, mock: AiohttpClientMocker, address: str = URL, **answer: Any
) -> str:
    """What the person reads when a call to the add-on goes like `answer`."""
    mock.clear_requests()
    mock.get(f"{address}/api/ha/x", **answer)
    entry = MockConfigEntry(domain=DOMAIN, data={CONF_URL: address, CONF_TOKEN: TOKEN})
    with pytest.raises(HomeAssistantError) as raised:
        await Applets(hass, entry).request("GET", "/api/ha/x", timeout=15)
    assert raised.value.__cause__ is not None
    text = str(raised.value)
    for hidden in ("Error", "ConnectionKey", TOKEN, "/api/"):
        assert hidden not in text
    return text


def not_connected(os_error: OSError, kind: type = aiohttp.ClientConnectorError) -> Exception:
    key = ConnectionKey("addon.test", 7424, False, True, None, None, None)
    return kind(key, os_error)


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (not_connected(ConnectionRefusedError(111, "Connect call failed")), "connection refused"),
        (not_connected(socket.gaierror(-2, "no name"), aiohttp.ClientConnectorDNSError), "the name was not found"),
        (not_connected(OSError(1, "bad handshake"), aiohttp.ClientConnectorSSLError), "no secure connection"),
        (aiohttp.ServerDisconnectedError(), "Server disconnected"),
        (aiohttp.ClientConnectionError("x" * 500), "x" * 100),
    ],
)
async def test_not_reaching_jeffi_says_where_and_why(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, error: Exception, reason: str
) -> None:
    text = await failure(hass, aioclient_mock, exc=error)
    assert text == f"Jeffi could not be reached at {URL}: {reason}"


async def test_no_answer_in_time_says_how_long(hass: HomeAssistant, aioclient_mock: AiohttpClientMocker) -> None:
    text = await failure(hass, aioclient_mock, exc=TimeoutError())
    assert text == f"Jeffi at {URL} did not answer within 15 seconds"


async def test_an_answer_that_is_not_json_is_not_called_unreachable(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    text = await failure(hass, aioclient_mock, text="<html>Sign in</html>")
    assert text == f"The answer from {URL} could not be read; something else may be answering at this address"


@pytest.mark.parametrize(
    "error",
    [
        not_connected(ConnectionRefusedError(111, "Connect call failed")),
        aiohttp.InvalidURL("http://ada:s3cret@addon.test:7424/base?key=q/api/ha/x"),
    ],
)
async def test_the_address_shown_has_no_user_password_path_or_query(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, error: Exception
) -> None:
    address = "http://ada:s3cret@addon.test:7424/base"
    text = await failure(hass, aioclient_mock, address, exc=error)
    assert f"at {URL}: " in text
    for hidden in ("ada", "s3cret", "base", "key="):
        assert hidden not in text
