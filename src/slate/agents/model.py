"""Which model an assistant turn or background run uses.

Slate is BYOK: there is no server key. Each call runs on the user's own key
(``services/model_keys.py``), described by a ``ModelConfig``:

- ``openrouter``: an OpenRouter id, routed only to zero-data-retention endpoints.
- ``openai_compatible``: any ``base_url`` that speaks the OpenAI chat completions API
  (api.openai.com/v1, a local gateway, another vendor).

``AGENT_MODEL=stub`` is a deterministic test model that needs no key and never
leaves the process; it is refused when Slate is served from a public HTTPS origin.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

# pydantic-ai is imported inside the functions that use it, so startup stays fast.
if TYPE_CHECKING:
    from pydantic_ai.messages import ModelMessage, ToolReturnPart
    from pydantic_ai.models import Model
    from pydantic_ai.models.function import AgentInfo, DeltaToolCalls, FunctionModel

STUB = "stub"
OPENROUTER = "openrouter"
OPENAI_COMPATIBLE = "openai_compatible"
PROVIDERS = (OPENROUTER, OPENAI_COMPATIBLE)
OPENROUTER_URL = "https://openrouter.ai/api/v1"
DEFAULT_MODEL = "openai/gpt-6-luna"
DEFAULT_TRANSCRIBE_MODEL = "openai/gpt-4o-mini-transcribe"
# Zero-data-retention endpoints only. A provider 5xx is retried, then OpenRouter
# falls back to the next model (also ZDR-routed) instead of failing the turn.
FALLBACK = "anthropic/claude-haiku-5.5"
ZDR: dict[str, Any] = {
    "openrouter_provider": {"zdr": True, "data_collection": "deny"},
    "max_retries": 2,
}
_cache: dict[tuple[str, str, str, str], Model] = {}


class AgentUnavailableError(Exception):
    """The assistant cannot run with this configuration; the message is safe to show."""


@dataclass(frozen=True)
class ModelConfig:
    """One user's model settings and decrypted key. The key never leaves this object."""

    provider: str
    model: str
    api_key: str = field(repr=False)
    base_url: str | None = None
    transcribe_model: str = ""

    @property
    def url(self) -> str:
        return OPENROUTER_URL if self.provider == OPENROUTER else (self.base_url or "")


def stub_allowed(public_url: str) -> bool:
    origin = urlsplit(public_url)
    return not (origin.scheme == "https" and origin.hostname not in ("localhost", "127.0.0.1"))


def resolve_model(config: ModelConfig) -> Model:
    if config.provider not in PROVIDERS or not config.model.strip() or not config.api_key:
        raise AgentUnavailableError("Add your AI key in Settings → Agents.")
    digest = hashlib.sha256(config.api_key.encode()).hexdigest()
    key = (config.provider, config.url, config.model, digest)
    model = _cache.get(key)
    if model is None:
        if config.provider == OPENAI_COMPATIBLE:
            from pydantic_ai.models.openai import OpenAIChatModel, OpenAIChatModelSettings
            from pydantic_ai.providers.openai import OpenAIProvider

            model = OpenAIChatModel(
                config.model,
                provider=OpenAIProvider(base_url=config.url, api_key=config.api_key),
                settings=OpenAIChatModelSettings(max_retries=2),
            )
        else:
            from pydantic_ai.models.openrouter import OpenRouterModel, OpenRouterModelSettings
            from pydantic_ai.providers.openrouter import OpenRouterProvider

            settings = OpenRouterModelSettings(**ZDR)
            if config.model != FALLBACK:
                settings["openrouter_models"] = [FALLBACK]
            model = OpenRouterModel(
                config.model,
                provider=OpenRouterProvider(api_key=config.api_key),
                settings=settings,
            )
        _cache[key] = model
    return model


def provider_label(config: ModelConfig | None, stub: bool = False) -> str:
    if stub:
        return "Test model (nothing leaves Slate)"
    if config is None:
        return "No key: add your own in Settings"
    if config.provider == OPENAI_COMPATIBLE:
        host = urlsplit(config.url).hostname or config.url
        return f"{config.model} at {host}, on your key"
    return f"{config.model} through OpenRouter on your key, zero-data-retention endpoints only"


# --- the stub -------------------------------------------------------------------------
#
# Reads the owner's latest message and this run's tool results, then calls real
# tools. Behaviors (case-insensitive):
# - lines starting with "- ": get_overview, then save_tasks with one task per line;
#   "#name" on a line files it in the project with that name.
# - an attached image: save_tasks with one task, "Task from image".
# - "complete SLT-n" / "delete SLT-n": that tool.
# - "[stub-fail]": fail after a few words.
# - anything else: a short fixed reply.


def _prompt(messages: Sequence[ModelMessage]) -> tuple[str, bool]:
    from pydantic_ai.messages import BinaryContent, UserPromptPart

    for message in reversed(messages):
        for part in getattr(message, "parts", []):
            if isinstance(part, UserPromptPart):
                if isinstance(part.content, str):
                    return part.content, False
                text = " ".join(c for c in part.content if isinstance(c, str))
                return text, any(isinstance(c, BinaryContent) for c in part.content)
    return "", False


def _returns(messages: Sequence[ModelMessage]) -> list[ToolReturnPart]:
    from pydantic_ai.messages import ModelRequest, ToolReturnPart, UserPromptPart

    parts = [p for m in messages if isinstance(m, ModelRequest) for p in m.parts]
    start = max((i for i, p in enumerate(parts) if isinstance(p, UserPromptPart)), default=-1)
    return [p for p in parts[start + 1 :] if isinstance(p, ToolReturnPart)]


def _content(part: ToolReturnPart) -> dict:
    value = part.content
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def _call(name: str, args: dict) -> DeltaToolCalls:
    from pydantic_ai.models.function import DeltaToolCall

    return {0: DeltaToolCall(name=name, json_args=json.dumps(args), tool_call_id=f"stub-{name}")}


def _untrusted(value: object) -> str:
    return value.get("untrusted", "") if isinstance(value, dict) else str(value or "")


async def _stub(
    messages: list[ModelMessage], info: AgentInfo
) -> AsyncIterator[str | DeltaToolCalls]:
    text, image = _prompt(messages)
    returns = _returns(messages)
    done = {r.tool_name: _content(r) for r in returns}
    lowered = text.lower()
    if "[stub-fail]" in lowered:
        yield "Starting"
        raise RuntimeError("stub failure")
    items = [line[2:].strip() for line in text.splitlines() if line.startswith("- ")]
    if items:
        if "get_overview" not in done:
            yield _call("get_overview", {})
            return
        if "save_tasks" not in done:
            projects = {
                _untrusted(p["name"]).lower(): p["id"]
                for p in done["get_overview"].get("projects", [])
            }
            tasks = []
            for item in items:
                fields: dict = {}
                match = re.search(r"#([\w-]+(?: [\w-]+)*)$", item)
                if match and match.group(1).lower() in projects:
                    fields["project_id"] = projects[match.group(1).lower()]
                    item = item[: match.start()].strip()
                tasks.append({"title": item, **fields})
            yield _call("save_tasks", {"tasks": tasks})
            return
        yield f"I drafted {len(items)} task(s)."
        return
    if image:
        if "save_tasks" not in done:
            yield _call("save_tasks", {"tasks": [{"title": "Task from image"}]})
            return
        yield "I read one to-do from the image."
        return
    for verb in ("complete", "delete"):
        match = re.search(rf"{verb} (SLT-\d+)", text, re.IGNORECASE)
        if match:
            tool = f"{verb}_task"
            if tool not in done:
                yield _call(tool, {"ref": match.group(1).upper()})
                return
            yield f"Done: {_untrusted(done[tool].get('summary'))}."
            return
    yield "I can read and change your tasks. "
    yield "Ask me to add, move, or complete something."


def stub_model() -> FunctionModel:
    from pydantic_ai.models.function import FunctionModel

    return FunctionModel(stream_function=_stub, model_name="stub")
