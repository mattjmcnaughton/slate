"""Each user's own AI key (BYOK), as in accanto (TDD 24) and aleph.

There is no server key. A user's chat turns, the background runs of the workspace
they own, and their voice memos run on the key they saved in Settings → Agents:
an OpenRouter key, or a key for any base URL that speaks the OpenAI API. Without
one, AI features are off and say so (``model_key_required``).

The key is Fernet ciphertext at rest under ``MODEL_KEY_ENCRYPTION_KEY``, checked
with the provider before it is stored, decrypted only to build a model, and never
returned, logged, or put in an error; reads show its last four characters. Only a
browser session reads or sets it, and no agent tool reaches it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING
from urllib.parse import urlsplit
from uuid import UUID

import httpx
import structlog

from slate.agents.model import (
    DEFAULT_MODEL,
    DEFAULT_TRANSCRIBE_MODEL,
    OPENAI_COMPATIBLE,
    OPENROUTER,
    PROVIDERS,
    ModelConfig,
)
from slate.domain import ModelKey

if TYPE_CHECKING:
    from slate.container import Container

log = structlog.get_logger(__name__)


class ModelKeyError(Exception):
    """A refusal the client can show; ``message`` never echoes the key."""

    def __init__(self, code: str, message: str, status: int) -> None:
        self.code, self.message, self.status = code, message, status
        super().__init__(f"{code}: {message}")


def required() -> ModelKeyError:
    return ModelKeyError(
        "model_key_required", "Add your AI key in Settings → Agents to use the agent.", 409
    )


def available(container: Container) -> bool:
    return bool(container.model_key_secret)


def _fernet(container: Container):  # noqa: ANN202
    from cryptography.fernet import Fernet

    if not available(container):
        raise ModelKeyError(
            "model_keys_unconfigured", "AI keys aren't available on this server yet.", 503
        )
    return Fernet(container.model_key_secret.encode())


def view(container: Container, key: ModelKey | None) -> dict:
    return {
        "available": available(container),
        "provider": key.provider if key else None,
        "base_url": key.base_url if key else None,
        "model": key.model if key else None,
        "transcribe_model": key.transcribe_model if key else None,
        "hint": key.hint if key else None,
    }


async def config_for(container: Container, user_id: UUID) -> ModelConfig | None:
    """The user's decrypted model settings, or None without a usable key."""
    if not available(container):
        return None
    async with container.uow_factory() as uow:
        return decrypt(container, await uow.model_keys.get_for_user(user_id))


def decrypt(container: Container, key: ModelKey | None) -> ModelConfig | None:
    if key is None or not available(container):
        return None
    from cryptography.fernet import InvalidToken

    try:
        secret = _fernet(container).decrypt(key.ciphertext.encode()).decode()
    except InvalidToken:
        log.warning("model_key_unreadable")
        return None
    return ModelConfig(
        provider=key.provider,
        model=key.model,
        api_key=secret,
        base_url=key.base_url,
        transcribe_model=key.transcribe_model,
    )


def _normalize(provider: str, base_url: str | None, model: str | None, transcribe: str | None):  # noqa: ANN202
    if provider not in PROVIDERS:
        raise ModelKeyError(
            "model_key_invalid", "Choose OpenRouter or an OpenAI-compatible URL.", 422
        )
    model = (model or "").strip()
    transcribe = (transcribe or "").strip()
    if provider == OPENROUTER:
        return None, model or DEFAULT_MODEL, transcribe or DEFAULT_TRANSCRIBE_MODEL
    url = (base_url or "").strip().rstrip("/")
    parts = urlsplit(url)
    local = parts.hostname in ("localhost", "127.0.0.1")
    if parts.scheme not in ("https",) and not (parts.scheme == "http" and local):
        raise ModelKeyError("model_key_invalid", "The base URL must start with https://.", 422)
    if not parts.hostname or parts.query or parts.fragment:
        raise ModelKeyError("model_key_invalid", "That base URL is not valid.", 422)
    if not model:
        raise ModelKeyError("model_key_invalid", "Name the model to use at that URL.", 422)
    return url, model, transcribe


async def check(config: ModelConfig, transport: httpx.AsyncBaseTransport | None = None) -> None:
    """Prove the key works before storing it: OpenRouter ``GET /key``, otherwise
    ``GET /models`` on the base URL. Refuses OpenRouter management keys."""
    path = "/key" if config.provider == OPENROUTER else "/models"
    try:
        async with httpx.AsyncClient(transport=transport, timeout=15) as client:
            r = await client.get(
                config.url + path, headers={"Authorization": f"Bearer {config.api_key}"}
            )
    except httpx.HTTPError as e:
        log.info("model_key_check_failed", error=type(e).__name__)
        raise ModelKeyError(
            "model_key_unreachable",
            "Couldn't reach the provider. Check the URL and try again.",
            502,
        ) from None
    log.info("model_key_checked", provider=config.provider, status=r.status_code)
    if r.status_code in (401, 403):
        raise ModelKeyError("model_key_rejected", "The provider refused that key.", 422)
    if r.status_code >= 400:
        raise ModelKeyError(
            "model_key_unreachable", f"The provider answered {r.status_code}. Try again.", 502
        )
    if config.provider == OPENROUTER:
        data = (r.json() or {}).get("data") or {}
        if data.get("is_management_key") or data.get("is_provisioning_key"):
            raise ModelKeyError(
                "model_key_rejected", "Paste an inference key, not a management key.", 422
            )


async def save(
    container: Container,
    user_id: UUID,
    *,
    provider: str,
    key: str,
    base_url: str | None,
    model: str | None,
    transcribe_model: str | None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict:
    fernet = _fernet(container)
    key = key.strip()
    if not 8 <= len(key) <= 400 or any(c.isspace() for c in key):
        raise ModelKeyError("model_key_invalid", "Paste the whole API key.", 422)
    url, model_id, transcribe = _normalize(provider, base_url, model, transcribe_model)
    config = ModelConfig(provider, model_id, key, url, transcribe)
    await check(config, transport)
    async with container.uow_factory() as uow:
        saved = await uow.model_keys.save(
            ModelKey(
                user_id=user_id,
                provider=provider,
                base_url=url,
                model=model_id,
                transcribe_model=transcribe,
                ciphertext=fernet.encrypt(key.encode()).decode(),
                hint=key[-4:],
            )
        )
        await uow.commit()
    log.info("model_key_saved", provider=provider)
    return view(container, saved)


async def read(container: Container, user_id: UUID) -> dict:
    if not available(container):
        return view(container, None)
    async with container.uow_factory() as uow:
        return view(container, await uow.model_keys.get_for_user(user_id))


async def remove(container: Container, user_id: UUID) -> dict:
    async with container.uow_factory() as uow:
        await uow.model_keys.delete_for_user(user_id)
        await uow.commit()
    log.info("model_key_removed")
    return view(container, None)


__all__ = ["OPENAI_COMPATIBLE", "ModelKeyError", "config_for", "decrypt", "read", "remove", "save"]
