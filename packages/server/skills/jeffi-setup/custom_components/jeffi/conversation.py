"""The Jeffi conversation agent: forwards what Assist heard to the add-on."""
from __future__ import annotations

import logging

import aiohttp

from homeassistant.components import conversation
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, CONF_URL, MATCH_ALL
from homeassistant.core import HomeAssistant
from homeassistant.helpers import intent
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.entity_platform import AddEntitiesCallback

_LOGGER = logging.getLogger(__name__)

TIMEOUT = aiohttp.ClientTimeout(total=30)


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    async_add_entities([JeffiConversation(entry)])


class JeffiConversation(conversation.ConversationEntity, conversation.AbstractConversationAgent):
    # Without a device, a nameless entity gets an id with the registry's unique id in it; this one is conversation.jeffi.
    _attr_has_entity_name = False
    _attr_name = "Jeffi"
    _attr_supported_features = conversation.ConversationEntityFeature.CONTROL

    def __init__(self, entry: ConfigEntry) -> None:
        self._entry = entry
        self._attr_unique_id = entry.entry_id

    @property
    def supported_languages(self) -> list[str] | str:
        return MATCH_ALL

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        conversation.async_set_agent(self.hass, self._entry, self)

    async def async_will_remove_from_hass(self) -> None:
        conversation.async_unset_agent(self.hass, self._entry)
        await super().async_will_remove_from_hass()

    async def async_process(self, user_input: conversation.ConversationInput) -> conversation.ConversationResult:
        payload = {
            "text": user_input.text,
            "conversation_id": user_input.conversation_id,
            "user_id": user_input.context.user_id if user_input.context else None,
            "device_id": user_input.device_id,
            "area_id": getattr(user_input, "area_id", None),
            "language": user_input.language,
        }
        payload = {key: value for key, value in payload.items() if value}
        speech = "Sorry, I could not reach Jeffi."
        conversation_id = user_input.conversation_id
        try:
            session = async_get_clientsession(self.hass)
            async with session.post(
                f"{self._entry.data[CONF_URL]}/api/assist/process",
                json=payload,
                headers={"Authorization": f"Bearer {self._entry.data[CONF_TOKEN]}"},
                timeout=TIMEOUT,
            ) as response:
                response.raise_for_status()
                body = await response.json()
            speech = body.get("response") or speech
            conversation_id = body.get("conversation_id") or conversation_id
        except Exception as err:  # noqa: BLE001 - spoken as a short apology, logged for the admin
            _LOGGER.warning("Jeffi Assist request failed: %s", err)
        reply = intent.IntentResponse(language=user_input.language)
        reply.async_set_speech(speech)
        return conversation.ConversationResult(response=reply, conversation_id=conversation_id)
