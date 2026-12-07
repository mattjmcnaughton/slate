"""Voice memos to text, through the assistant's provider and key.

OpenRouter and OpenAI both serve an OpenAI-compatible ``/audio/transcriptions``
endpoint, so one client covers both. The audio is sent once and never stored.
``AGENT_MODEL=stub`` returns a fixed transcript without leaving the process.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from slate.agents.model import OPENAI, OPENROUTER, STUB

if TYPE_CHECKING:
    from slate.container import Container

log = structlog.get_logger(__name__)

STUB_TEXT = "Buy oat milk tomorrow"
BASE_URLS = {OPENROUTER: "https://openrouter.ai/api/v1", OPENAI: None}
SUFFIX = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/wav": "wav"}


class SpeechUnavailableError(Exception):
    """Voice is not configured; the message is safe to show."""


class SpeechFailedError(Exception):
    """The provider did not transcribe; the message is safe to show."""


async def transcribe(container: Container, audio: bytes, content_type: str) -> str:
    if container.agent_model.strip() == STUB:
        return STUB_TEXT
    model = container.transcribe_model.strip()
    if not model or not container.agent_api_key or container.agent_provider not in BASE_URLS:
        raise SpeechUnavailableError("Voice memos are not configured.")
    if container.agent_provider == OPENAI:
        model = model.removeprefix("openai/")
    from openai import AsyncOpenAI

    client = AsyncOpenAI(
        api_key=container.agent_api_key,
        base_url=BASE_URLS[container.agent_provider],
        max_retries=1,
        timeout=60,
    )
    suffix = SUFFIX.get(content_type.split(";")[0].strip(), "webm")
    try:
        result = await client.audio.transcriptions.create(
            model=model, file=(f"memo.{suffix}", audio, content_type)
        )
    except Exception as e:
        log.warning("transcribe_failed", error=type(e).__name__)
        raise SpeechFailedError("Could not turn that recording into text. Try again.") from None
    return result.text.strip()
