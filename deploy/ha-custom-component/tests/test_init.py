"""Setup and unload."""
from __future__ import annotations

from pytest_homeassistant_custom_component.common import MockConfigEntry

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant

from custom_components.jeffi.const import DOMAIN

from .conftest import setup


async def test_setup_loads_the_conversation_agent_and_the_services(hass: HomeAssistant, entry: MockConfigEntry) -> None:
    await setup(hass, entry)
    assert entry.state is ConfigEntryState.LOADED
    conversation_state = hass.states.get("conversation.jeffi")
    assert conversation_state is not None
    assert conversation_state.attributes["friendly_name"] == "Jeffi"
    assert hass.states.async_entity_ids("sensor") == []
    assert set(hass.services.async_services_for_domain(DOMAIN)) == {"run_applet", "get_applet_result"}


async def test_unload(hass: HomeAssistant, entry: MockConfigEntry) -> None:
    await setup(hass, entry)
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    assert entry.state is ConfigEntryState.NOT_LOADED
