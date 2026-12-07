"""Each user's key picks the model: OpenRouter, or any OpenAI-compatible base URL."""

from __future__ import annotations

import pytest
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.models.openrouter import OpenRouterModel

from slate.agents.model import (
    OPENAI_COMPATIBLE,
    OPENROUTER,
    AgentUnavailableError,
    ModelConfig,
    resolve_model,
    stub_allowed,
)


def test_openrouter_key_routes_through_openrouter():
    model = resolve_model(ModelConfig(OPENROUTER, "openai/gpt-6-luna", "sk-or-aaaa"))
    assert isinstance(model, OpenRouterModel)
    assert model.model_name == "openai/gpt-6-luna"


def test_compatible_key_calls_its_own_base_url():
    config = ModelConfig(OPENAI_COMPATIBLE, "gpt-6-luna", "sk-bbbb", "https://llm.example.com/v1")
    model = resolve_model(config)
    assert isinstance(model, OpenAIChatModel)
    assert model.model_name == "gpt-6-luna"
    assert str(model.client.base_url).startswith("https://llm.example.com/v1")


def test_two_users_with_different_keys_get_different_models():
    a = resolve_model(ModelConfig(OPENROUTER, "openai/gpt-6-luna", "sk-or-user-a"))
    b = resolve_model(ModelConfig(OPENROUTER, "openai/gpt-6-luna", "sk-or-user-b"))
    assert a is not b


def test_no_key_is_refused():
    with pytest.raises(AgentUnavailableError):
        resolve_model(ModelConfig(OPENROUTER, "openai/gpt-6-luna", ""))


def test_stub_is_refused_on_a_public_https_origin():
    assert stub_allowed("") and stub_allowed("http://localhost:8000")
    assert not stub_allowed("https://slate.example.com")
