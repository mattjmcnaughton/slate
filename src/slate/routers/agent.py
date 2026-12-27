"""The sidebar assistant, its settings, and Pending changes.

Settings, the conversation, and applying or dismissing Pending changes need a
browser session: no API key (REST or MCP) can change the Agent mode, edit
AGENT.md, or apply what an agent drafted. REST keys may list Pending changes.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, SecretStr

from slate.agents.model import provider_label
from slate.deps import BrowserUserDep, ContainerDep, UserDep
from slate.domain import AgentMode, PendingStatus
from slate.repositories.base import NotFoundError
from slate.services import images as image_service
from slate.services.agent import AgentError, AgentTurns
from slate.services.model_keys import ModelKeyError
from slate.services.tools import (
    ToolContext,
    ToolError,
    apply_pending,
    dismiss_pending,
    pending_json,
    undo_applied,
)

router = APIRouter(prefix="/api")

ERRORS: dict[int | str, dict[str, Any]] = {
    401: {"description": "Not signed in"},
    403: {"description": "Needs a browser session, not an API key"},
}


class AgentSettingsOut(BaseModel):
    enabled: bool = Field(description="Whether the sidebar assistant is on for this workspace.")
    mode: AgentMode = Field(
        description="suggest: agent writes become Pending changes. apply: they run at once "
        "(deletes still wait). Applies to the sidebar and MCP clients."
    )
    instructions: str = Field(description="AGENT.md: standing instructions for the assistant.")
    provider: str = Field(description="Where messages are sent: the owner's own key, or none.")
    daily_message_cap: int
    has_model_key: bool = Field(
        default=False, description="The owner saved an AI key; without one AI features are off."
    )


class ModelKeyOut(BaseModel):
    available: bool = Field(description="False when this server can't store keys.")
    provider: Literal["openrouter", "openai_compatible"] | None = None
    base_url: str | None = None
    model: str | None = None
    transcribe_model: str | None = None
    hint: str | None = Field(default=None, description="The key's last four characters.")


class ModelKeyIn(BaseModel):
    provider: Literal["openrouter", "openai_compatible"]
    key: SecretStr = Field(description="The API key. Never returned or logged.")
    base_url: str | None = Field(default=None, max_length=500)
    model: str | None = Field(default=None, max_length=200)
    transcribe_model: str | None = Field(default=None, max_length=200)


class AgentSettingsPatch(BaseModel):
    enabled: bool | None = None
    mode: AgentMode | None = None
    instructions: str | None = Field(default=None, max_length=20_000)


class PendingChangeOut(BaseModel):
    id: UUID
    tool: str = Field(description="The catalog tool that will run, such as save_tasks.")
    origin: str = Field(
        description="agent (the sidebar), mcp, or a background agent's key "
        "(duplicates, triage, categorize, cleanup)."
    )
    agent_id: UUID | None = Field(default=None, description="mcp: the client's named agent.")
    status: PendingStatus
    summary: str
    reason: str | None = Field(default=None, description="Why a background agent wants it.")
    task_id: UUID | None = None
    duplicate_id: UUID | None = Field(default=None, description="merge_tasks: the duplicate.")
    changes: list[dict[str, Any]] = Field(
        default=[], description="Fields it changes: [{field, from, to}]."
    )
    auto_applied: bool = Field(
        default=False, description="A background agent applied it without asking."
    )
    undoable: bool = Field(
        default=False, description="Applied by a background agent on its own; can be undone."
    )
    input: dict[str, Any] = Field(description="The tool's arguments; editable before applying.")
    result: dict[str, Any] | None
    error: str | None
    created_at: datetime | None
    resolved_at: datetime | None


class ApplyIn(BaseModel):
    input: dict[str, Any] | None = Field(
        default=None, description="Edited arguments; omit to apply the draft as it is."
    )


class MessageOut(BaseModel):
    id: UUID
    role: Literal["owner", "agent"]
    content: str
    image_count: int
    pending_change_ids: list[str]
    created_at: datetime | None


def _turns(request: Request) -> AgentTurns:
    return request.app.state.agent_turns


def _ctx(container: Any, user: Any) -> ToolContext:
    return ToolContext(container.uow_factory, container.clock, user, "agent")


@router.get(
    "/agent/settings",
    tags=["assistant"],
    response_model=AgentSettingsOut,
    responses=ERRORS,
    summary="Assistant settings",
)
async def get_agent_settings(user: BrowserUserDep, container: ContainerDep) -> AgentSettingsOut:
    from slate.agents.model import STUB
    from slate.services.model_keys import config_for

    async with container.uow_factory(user.workspace_id) as uow:
        s = await uow.settings.get()
    config = await config_for(container, user.id)
    return AgentSettingsOut(
        enabled=s.agent_enabled,
        mode=s.agent_mode,
        instructions=s.agent_instructions,
        provider=provider_label(config, stub=container.agent_model.strip() == STUB),
        daily_message_cap=container.agent_daily_message_cap,
        has_model_key=config is not None,
    )


KEY_ERRORS: dict[int | str, dict[str, Any]] = {
    **ERRORS,
    422: {"description": "model_key_invalid or model_key_rejected"},
    502: {"description": "model_key_unreachable: the provider did not answer"},
    503: {"description": "model_keys_unconfigured: this server can't store keys"},
}


def _key_error(e: ModelKeyError) -> HTTPException:
    return HTTPException(e.status, {"code": e.code, "message": e.message})


@router.get(
    "/model-key",
    tags=["assistant"],
    response_model=ModelKeyOut,
    responses=ERRORS,
    summary="Your AI key",
)
async def get_model_key(user: BrowserUserDep, container: ContainerDep) -> dict:
    """Which key you saved, without the key itself."""
    from slate.services import model_keys

    return await model_keys.read(container, user.id)


@router.put(
    "/model-key",
    tags=["assistant"],
    response_model=ModelKeyOut,
    responses=KEY_ERRORS,
    summary="Save your AI key",
)
async def put_model_key(
    body: ModelKeyIn, user: BrowserUserDep, request: Request, container: ContainerDep
) -> dict:
    """Checks the key with the provider, then stores it encrypted. Replaces any saved key."""
    from slate.services import model_keys

    try:
        return await model_keys.save(
            container,
            user.id,
            provider=body.provider,
            key=body.key.get_secret_value(),
            base_url=body.base_url,
            model=body.model,
            transcribe_model=body.transcribe_model,
            transport=getattr(request.app.state, "model_key_transport", None),
        )
    except model_keys.ModelKeyError as e:
        raise _key_error(e) from None


@router.delete(
    "/model-key",
    tags=["assistant"],
    response_model=ModelKeyOut,
    responses=ERRORS,
    summary="Remove your AI key",
)
async def delete_model_key(user: BrowserUserDep, container: ContainerDep) -> dict:
    from slate.services import model_keys

    return await model_keys.remove(container, user.id)


@router.patch(
    "/agent/settings",
    tags=["assistant"],
    response_model=AgentSettingsOut,
    responses=ERRORS,
    summary="Change assistant settings",
)
async def patch_agent_settings(
    body: AgentSettingsPatch, user: BrowserUserDep, container: ContainerDep
) -> AgentSettingsOut:
    async with container.uow_factory(user.workspace_id) as uow:
        s = await uow.settings.get()
        if body.enabled is not None:
            s.agent_enabled = body.enabled
        if body.mode is not None:
            s.agent_mode = body.mode
        if body.instructions is not None:
            s.agent_instructions = body.instructions
        await uow.settings.save(s)
        await uow.commit()
    return await get_agent_settings(user, container)


@router.get(
    "/pending-changes",
    tags=["pending changes"],
    response_model=list[PendingChangeOut],
    responses=ERRORS,
    summary="List Pending changes",
)
async def list_pending(
    user: UserDep,
    container: ContainerDep,
    status: Annotated[PendingStatus | Literal["all"], Query()] = PendingStatus.PENDING,
) -> list[dict]:
    """Changes drafted by the assistant or MCP clients. Newest last."""
    async with container.uow_factory(user.workspace_id) as uow:
        rows = await uow.pending_changes.list(None if status == "all" else status)
    return [pending_json(p) for p in rows[-200:]]


@router.post(
    "/pending-changes/{pending_id}/apply",
    tags=["pending changes"],
    response_model=PendingChangeOut,
    responses={
        **ERRORS,
        404: {"description": "No such Pending change"},
        422: {"description": "The input was rejected; the change stays pending"},
    },
    summary="Apply a Pending change",
)
async def apply_pending_change(
    pending_id: UUID, body: ApplyIn, user: BrowserUserDep, container: ContainerDep
) -> dict:
    """Runs the drafted write once. Applying again returns the same result."""
    try:
        return pending_json(await apply_pending(_ctx(container, user), pending_id, body.input))
    except NotFoundError as e:
        raise HTTPException(404, "Pending change not found") from e
    except ToolError as e:
        raise HTTPException(409 if e.code == "conflict" else 422, e.message) from e


@router.post(
    "/pending-changes/{pending_id}/dismiss",
    tags=["pending changes"],
    response_model=PendingChangeOut,
    responses={**ERRORS, 404: {"description": "No such Pending change"}},
    summary="Dismiss a Pending change",
)
async def dismiss_pending_change(
    pending_id: UUID, user: BrowserUserDep, container: ContainerDep
) -> dict:
    try:
        return pending_json(await dismiss_pending(_ctx(container, user), pending_id))
    except NotFoundError as e:
        raise HTTPException(404, "Pending change not found") from e


@router.get(
    "/agent/conversation",
    tags=["assistant"],
    response_model=list[MessageOut],
    responses=ERRORS,
    summary="Your conversation with the assistant",
)
async def get_conversation(user: BrowserUserDep, request: Request) -> list:
    return await _turns(request).read(user)


@router.delete(
    "/agent/conversation",
    tags=["assistant"],
    status_code=204,
    responses=ERRORS,
    summary="Clear your conversation",
)
async def clear_conversation(user: BrowserUserDep, request: Request) -> None:
    """Pending changes it drafted stay listed."""
    await _turns(request).clear(user)


class _Stream(StreamingResponse):
    def __init__(self, content: Any, release: Any) -> None:
        super().__init__(
            content,
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )
        self.release = release

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.release()


@router.post(
    "/agent/messages",
    tags=["assistant"],
    responses={
        **ERRORS,
        200: {
            "content": {"text/event-stream": {}},
            "description": "SSE: delta, tool, pending_change, applied, done, or error",
        },
        409: {"description": "Assistant off, or a reply is already in progress"},
        422: {"description": "Empty message, or an image was rejected"},
        429: {"description": "Daily cap reached, or the assistant is busy"},
        503: {"description": "The assistant is not configured"},
    },
    summary="Send a message to the assistant",
)
async def send_message(user: BrowserUserDep, request: Request) -> StreamingResponse:
    """Multipart form: ``content`` (text), optional ``screen`` (what the owner is
    looking at), and up to 4 ``images`` (JPEG, PNG, or WebP, 5 MB each). Images
    are re-encoded in memory for this turn and never stored."""
    form = await request.form(
        max_files=image_service.MAX_IMAGES + 1,
        max_fields=10,
        max_part_size=image_service.MAX_IMAGE_BYTES + 1024,
    )
    content = form.get("content") or ""
    screen = form.get("screen") or None
    files = [f for f in form.getlist("images") if not isinstance(f, str)]
    if not isinstance(content, str) or not (screen is None or isinstance(screen, str)):
        raise HTTPException(422, "content and screen must be text")
    raw = [await f.read(image_service.MAX_IMAGE_BYTES + 1) for f in files]
    try:
        normalized = await asyncio.to_thread(image_service.normalize_all, raw)
    except image_service.ImageRejectedError as e:
        raise HTTPException(422, str(e)) from e
    turns = _turns(request)
    try:
        turn = await turns.admit(
            user, content, images=normalized, screen=(screen or "")[:80] or None
        )
    except AgentError as e:
        raise HTTPException(e.status, {"code": e.code, "message": e.message}) from e

    def done() -> None:
        turns.release(turn)
        # The reply's tools may write long after the response began, which is when the
        # app's middleware woke these; wake them again now that every write is in.
        state = request.app.state
        for runner in (state.reminders, state.calendar_pusher, state.background):
            runner.wake()

    return _Stream(turns.stream(turn), done)


# --- background agents ----------------------------------------------------------------


class BackgroundAgentOut(BaseModel):
    key: str
    name: str
    does: str
    runs: str
    enabled: bool = Field(description="Off: it never runs, and nothing it reads is sent.")
    mode: Literal["propose", "auto", "autonomous"]
    trigger: Literal["save", "schedule"] = Field(
        description="save: shortly after you change items. schedule: once a day at hour."
    )
    hour: int = Field(description="Hour of the day (0-23, workspace time zone) for schedule.")
    budget: dict[str, int] = Field(description="Model calls today: {used, cap}.")
    last_run_at: str | None


class BackgroundAgentPatch(BaseModel):
    enabled: bool | None = None
    mode: Literal["propose", "auto", "autonomous"] | None = None
    trigger: Literal["save", "schedule"] | None = None
    hour: int | None = Field(default=None, ge=0, le=23)


@router.get(
    "/agents",
    tags=["background agents"],
    response_model=list[BackgroundAgentOut],
    responses=ERRORS,
    summary="Background agents and their modes",
)
async def list_background_agents(user: BrowserUserDep, container: ContainerDep) -> list[dict]:
    from slate.services import background

    return await background.list_agents(container, user.workspace_id)


@router.patch(
    "/agents/{key}",
    tags=["background agents"],
    response_model=BackgroundAgentOut,
    responses={**ERRORS, 404: {"description": "No such agent"}},
    summary="Turn a background agent on or off, or change its mode or when it runs",
)
async def patch_background_agent(
    key: str,
    body: BackgroundAgentPatch,
    request: Request,
    user: BrowserUserDep,
    container: ContainerDep,
) -> dict:
    from slate.services import background

    try:
        await background.configure(
            container,
            user.workspace_id,
            key,
            enabled=body.enabled,
            mode=body.mode,
            trigger=body.trigger,
            hour=body.hour,
        )
    except KeyError as e:
        raise HTTPException(404, "No such agent") from e
    await request.app.state.background.refresh(user.workspace_id)
    agents = await background.list_agents(container, user.workspace_id)
    return next(a for a in agents if a["key"] == key)


class AgentRunOut(BaseModel):
    proposed: int
    applied: int
    skipped: Literal["off", "no_key", "cap", "failed", "bulk"] | None = Field(
        default=None,
        description="Why it did not look: it is off, no AI key, the day's model calls are spent, "
        "the provider did not answer, or the new items were a bulk add.",
    )


@router.post(
    "/agents/{key}/run",
    tags=["background agents"],
    response_model=AgentRunOut,
    response_model_exclude_none=True,
    responses={**ERRORS, 404: {"description": "No such agent"}},
    summary="Run a background agent now",
)
async def run_background_agent(key: str, user: BrowserUserDep, container: ContainerDep) -> dict:
    from slate.services import background

    if key not in background.AGENTS:
        raise HTTPException(404, "No such agent")
    return await background.run_agent(container, user.workspace_id, key)


@router.post(
    "/pending-changes/{pending_id}/undo",
    tags=["pending changes"],
    response_model=PendingChangeOut,
    responses={**ERRORS, 404: {"description": "No such Pending change"}},
    summary="Undo a change a background agent applied",
)
async def undo_pending_change(
    pending_id: UUID, user: BrowserUserDep, container: ContainerDep
) -> dict:
    try:
        return pending_json(await undo_applied(_ctx(container, user), pending_id))
    except NotFoundError as e:
        raise HTTPException(404, "Pending change not found") from e
    except ToolError as e:
        raise HTTPException(409 if e.code == "conflict" else 422, e.message) from e


MAX_AUDIO_BYTES = 10 * 1024 * 1024


@router.post(
    "/agent/transcribe",
    tags=["assistant"],
    responses={
        **ERRORS,
        413: {"description": "The recording is too long"},
        409: {"description": "model_key_required: add your AI key in Settings"},
        502: {"description": "The speech-to-text model did not answer"},
    },
    summary="Turn a voice memo into text",
)
async def transcribe(user: BrowserUserDep, request: Request, container: ContainerDep) -> dict:
    """Multipart field ``audio`` (webm, ogg, mp4, or wav). The audio is sent to the
    speech-to-text model on your own AI key and never stored."""
    from slate.services import speech

    form = await request.form(max_files=1, max_fields=2, max_part_size=MAX_AUDIO_BYTES + 1024)
    audio = form.get("audio")
    if audio is None or isinstance(audio, str):
        raise HTTPException(422, "Send the recording as the audio field")
    data = await audio.read(MAX_AUDIO_BYTES + 1)
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(413, "That recording is too long")
    if not data:
        raise HTTPException(422, "The recording is empty")
    try:
        text = await speech.transcribe(container, user.id, data, audio.content_type or "audio/webm")
    except speech.SpeechUnavailableError as e:
        raise _key_error(e) from e
    except speech.SpeechFailedError as e:
        raise HTTPException(502, str(e)) from e
    return {"text": text}
