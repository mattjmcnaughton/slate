"""AGENT_PROVIDER routes the assistant to OpenRouter or to the OpenAI API directly."""

from __future__ import annotations

import pytest
from pydantic_ai.models.openai import OpenAIResponsesModel
from pydantic_ai.models.openrouter import OpenRouterModel

from slate.agents.model import AgentUnavailableError, resolve_model
from slate.config import Settings
from slate.container import build_container


@pytest.fixture
def env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    for name in ("AGENT_PROVIDER", "AGENT_MODEL", "OPENROUTER_API_KEY", "OPENAI_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SLATE_STORAGE", "memory")
    monkeypatch.setenv("SLATE_AUTH", "dev")
    return monkeypatch


def _model(env: pytest.MonkeyPatch, **values: str):
    for name, value in values.items():
        env.setenv(name.upper(), value)
    c = build_container(Settings(_env_file=None))
    return resolve_model(c.agent_provider, c.agent_model, c.agent_api_key)


def test_openai_provider_calls_openai_directly_with_its_own_key(env):
    model = _model(
        env,
        agent_provider="openai",
        agent_model="openai/gpt-6-luna",
        openrouter_api_key="sk-or-unused",
        openai_api_key="sk-openai",
    )
    assert isinstance(model, OpenAIResponsesModel)
    assert model.model_name == "gpt-6-luna"


def test_openai_provider_ignores_an_openrouter_key(env):
    with pytest.raises(AgentUnavailableError, match="OPENAI_API_KEY"):
        _model(env, agent_provider="openai", openrouter_api_key="sk-or-only")


def test_openrouter_stays_the_default(env):
    model = _model(env, openrouter_api_key="sk-or", openai_api_key="sk-openai")
    assert isinstance(model, OpenRouterModel)
    assert model.model_name == "openai/gpt-6-luna"
