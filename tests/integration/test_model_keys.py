"""BYOK: each user saves their own AI key; without one, AI features are off."""

from __future__ import annotations

import httpx
from cryptography.fernet import Fernet

from tests.integration.test_api import _client, _container, _sign_in

SECRET = Fernet.generate_key().decode()
KEY = "sk-or-v1-abcdefgh1234WXYZ"


def provider(status: int = 200, data: dict | None = None, seen: list | None = None):
    def handle(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(status, json={"data": data or {"label": "sk-or-…"}})

    return httpx.MockTransport(handle)


def _app(transport=None, **kw):
    c = _client(_container(model_key_secret=kw.pop("secret", SECRET), **kw))
    c.__enter__()
    c.app.state.model_key_transport = transport or provider()  # ty: ignore[missing-attribute]
    _sign_in(c)
    return c


def save_key(c, **body) -> httpx.Response:
    return c.put("/api/model-key", json={"provider": "openrouter", "key": KEY, **body})


def test_saved_key_is_checked_stored_encrypted_and_never_returned():
    seen: list[httpx.Request] = []
    c = _app(provider(seen=seen))
    assert c.get("/api/model-key").json()["provider"] is None
    assert c.get("/api/agent/settings").json()["has_model_key"] is False

    r = save_key(c)
    assert r.status_code == 200, r.text
    assert KEY not in r.text
    assert r.json() | {"model": None} == {
        "available": True,
        "provider": "openrouter",
        "base_url": None,
        "model": None,
        "transcribe_model": "openai/gpt-4o-mini-transcribe",
        "hint": "WXYZ",
    }
    assert str(seen[0].url) == "https://openrouter.ai/api/v1/key"
    assert seen[0].headers["authorization"] == f"Bearer {KEY}"
    for path in ("/api/model-key", "/api/agent/settings"):
        assert KEY not in c.get(path).text
    settings = c.get("/api/agent/settings").json()
    assert settings["has_model_key"] is True and "your key" in settings["provider"]

    assert c.delete("/api/model-key").json()["provider"] is None
    assert c.get("/api/agent/settings").json()["has_model_key"] is False


def test_compatible_url_is_checked_at_its_models_endpoint():
    seen: list[httpx.Request] = []
    c = _app(provider(seen=seen))
    r = save_key(
        c, provider="openai_compatible", base_url="https://llm.example.com/v1/", model="m-1"
    )
    assert r.status_code == 200, r.text
    assert (r.json()["base_url"], r.json()["model"]) == ("https://llm.example.com/v1", "m-1")
    assert str(seen[0].url) == "https://llm.example.com/v1/models"


def test_bad_keys_and_urls_are_refused_without_echoing_the_key():
    c = _app(provider(401))
    r = save_key(c)
    assert (r.status_code, r.json()["detail"]["code"]) == (422, "model_key_rejected")
    assert KEY not in r.text
    assert c.get("/api/model-key").json()["provider"] is None

    c = _app(provider(data={"is_management_key": True}))
    assert save_key(c).json()["detail"]["code"] == "model_key_rejected"

    plain = save_key(c, provider="openai_compatible", base_url="http://llm.example.com", model="m")
    assert (plain.status_code, plain.json()["detail"]["code"]) == (422, "model_key_invalid")


def test_without_a_key_the_agent_and_voice_say_to_add_one():
    c = _app()
    r = c.post("/api/agent/messages", data={"content": "hi"})
    assert (r.status_code, r.json()["detail"]["code"]) == (409, "model_key_required")
    files = {"audio": ("memo.webm", b"\x1a\x45\xdf\xa3", "audio/webm")}
    r = c.post("/api/agent/transcribe", files=files)
    assert (r.status_code, r.json()["detail"]["code"]) == (409, "model_key_required")


def test_a_server_without_an_encryption_key_cannot_store_keys():
    c = _app(secret="")
    assert c.get("/api/model-key").json()["available"] is False
    r = save_key(c)
    assert (r.status_code, r.json()["detail"]["code"]) == (503, "model_keys_unconfigured")
