"""Voice memos to text, on the user's own AI key (services/model_keys.py).

OpenRouter and OpenAI-compatible providers serve ``/audio/transcriptions``, so one
client covers both. The audio is sent once and never stored. ``AGENT_MODEL=stub``
returns a fixed transcript without leaving the process.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import structlog

from slate.agents.model import STUB, stub_allowed
from slate.services.model_keys import ModelKeyError, config_for, required

if TYPE_CHECKING:
    from uuid import UUID

    from slate.container import Container

log = structlog.get_logger(__name__)

STUB_TEXT = "Buy oat milk tomorrow"
SUFFIX = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/wav": "wav"}


class SpeechUnavailableError(ModelKeyError):
    """Voice can't run for this user; ``code`` and the message are safe to show."""


class SpeechFailedError(Exception):
    """The provider did not transcribe; the message is safe to show."""


async def transcribe(container: Container, user_id: UUID, audio: bytes, content_type: str) -> str:
    if container.agent_model.strip() == STUB and stub_allowed(container.public_url):
        return STUB_TEXT
    config = await config_for(container, user_id)
    if config is None:
        e = required()
        raise SpeechUnavailableError(e.code, e.message, e.status)
    if not config.transcribe_model.strip():
        raise SpeechUnavailableError(
            "transcribe_model_required",
            "Name a speech-to-text model with your AI key in Settings → Agents.",
            409,
        )
    from openai import AsyncOpenAI

    client = AsyncOpenAI(api_key=config.api_key, base_url=config.url, max_retries=1, timeout=60)
    suffix = SUFFIX.get(content_type.split(";")[0].strip(), "webm")
    try:
        result = await client.audio.transcriptions.create(
            model=config.transcribe_model.strip(), file=(f"memo.{suffix}", audio, content_type)
        )
    except Exception as e:
        log.warning("transcribe_failed", error=type(e).__name__)
        raise SpeechFailedError("Could not turn that recording into text. Try again.") from None
    return result.text.strip()
