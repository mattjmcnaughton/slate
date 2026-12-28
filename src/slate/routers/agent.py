"""The sidebar assistant, its settings, and Pending changes.

Settings, conversations, and applying or dismissing Pending changes need a
browser session: no API key (REST or MCP) can change the Agent mode, edit
How I work, or apply what an agent drafted. REST keys may list Pending changes.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from slate.agents.model import provider_label
from slate.deps import BrowserUserDep, ContainerDep, UserDep
from slate.domain import AgentMode, PendingStatus
from slate.repositories.base import NotFoundError
from slate.services import images as image_service
from slate.services.agent import AgentError, AgentTurns, Conversations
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
    instructions: str = Field(description="How I work: the owner's rules every agent follows.")
    provider: str = Field(description="Where messages are sent: the owner's own key, or none.")
    has_model_key: bool = Field(
        default=False,
        description="The owner saved an AI key (or the test model is in use); "
        "without one AI features are off.",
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
        "(duplicates, triage, gardener, plan; categorize and cleanup on old changes)."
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
    plan: dict[str, Any] | None = Field(
        default=None,
        description="The morning plan's: the day it planned (date), and either the time it "
        "gives the item (start, minutes) or the day it moves it to (move_to).",
    )
    auto_applied: bool = Field(
        default=False,
        description="An agent applied it without asking: the assistant or an MCP client in "
        "Agent mode apply, or a background agent.",
    )
    undoable: bool = Field(default=False, description="Applied, and Undo can take it back.")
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


class ConversationSummary(BaseModel):
    id: UUID
    title: str
    created_at: datetime
    last_message_at: datetime
    message_count: int
    archived: bool


class ConversationList(BaseModel):
    conversations: list[ConversationSummary] = Field(
        description="Unarchived conversations, newest last message first."
    )
    resume: UUID | None = Field(
        description="The conversation a message sent without conversation_id would continue "
        "right now: the newest one, if its last message is under 2 hours old."
    )


class ConversationOut(BaseModel):
    id: UUID
    title: str
    archived: bool
    messages: list[MessageOut] = Field(description="Oldest first.")


class ConversationPatch(BaseModel):
    title: (
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
        | None
    ) = None
    archived: bool | None = Field(
        default=None, description="Archiving hides it from the list and deletes nothing."
    )


def _summary(c: Any) -> ConversationSummary:
    return ConversationSummary(
        id=c.id,
        title=c.title,
        created_at=c.created_at,
        last_message_at=c.last_message_at,
        message_count=c.message_count,
        archived=c.archived_at is not None,
    )


def _agent_http(e: AgentError) -> HTTPException:
    return HTTPException(e.status, {"code": e.code, "message": e.message})


def _turns(request: Request) -> AgentTurns:
    return request.app.state.agent_turns


def _ctx(container: Any, user: Any) -> ToolContext:
    return ToolContext(container.uow_factory, container.clock, user, "agent", container=container)


@router.get(
    "/agent/settings",
    tags=["assistant"],
    response_model=AgentSettingsOut,
    responses=ERRORS,
    summary="Assistant settings",
)
async def get_agent_settings(user: BrowserUserDep, container: ContainerDep) -> AgentSettingsOut:
    from slate.agents.model import STUB, stub_allowed
    from slate.services.model_keys import config_for

    async with container.uow_factory(user.workspace_id) as uow:
        s = await uow.settings.get()
    config = await config_for(container, user.id)
    stub = container.agent_model.strip() == STUB
    return AgentSettingsOut(
        enabled=s.agent_enabled,
        mode=s.agent_mode,
        instructions=s.agent_instructions,
        provider=provider_label(config, stub=stub),
        has_model_key=config is not None or (stub and stub_allowed(container.public_url)),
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
    """Changes agents drafted, and those they applied without asking. Newest last: the
    latest 200, and before them everything still pending."""
    async with container.uow_factory(user.workspace_id) as uow:
        rows = await uow.pending_changes.list(None if status == "all" else status)
    waiting = [p for p in rows[:-200] if p.status == PendingStatus.PENDING]
    return [pending_json(p) for p in waiting + rows[-200:]]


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


CONVERSATION_ERRORS: dict[int | str, dict[str, Any]] = {
    **ERRORS,
    404: {"description": "No such conversation of yours"},
}


@router.get(
    "/agent/conversations",
    tags=["assistant"],
    response_model=ConversationList,
    responses=ERRORS,
    summary="Your conversations with the assistant",
)
async def list_conversations(user: BrowserUserDep, container: ContainerDep) -> ConversationList:
    """Kept until archived. Pending changes a conversation drafted stay listed whatever
    happens to it."""
    found, resume = await Conversations(container).listing(user)
    return ConversationList(conversations=[_summary(c) for c in found], resume=resume)


@router.get(
    "/agent/conversations/{conversation_id}",
    tags=["assistant"],
    response_model=ConversationOut,
    responses=CONVERSATION_ERRORS,
    summary="A conversation and its messages",
)
async def get_conversation(
    conversation_id: UUID, user: BrowserUserDep, container: ContainerDep
) -> ConversationOut:
    try:
        convo, messages = await Conversations(container).read(user, conversation_id)
    except AgentError as e:
        raise _agent_http(e) from e
    return ConversationOut(
        id=convo.id,
        title=convo.title,
        archived=convo.archived_at is not None,
        messages=[MessageOut.model_validate(m, from_attributes=True) for m in messages],
    )


@router.patch(
    "/agent/conversations/{conversation_id}",
    tags=["assistant"],
    response_model=ConversationSummary,
    responses=CONVERSATION_ERRORS,
    summary="Rename, archive, or unarchive a conversation",
)
async def patch_conversation(
    conversation_id: UUID, body: ConversationPatch, user: BrowserUserDep, container: ContainerDep
) -> ConversationSummary:
    try:
        convo = await Conversations(container).change(
            user, conversation_id, title=body.title, archived=body.archived
        )
    except AgentError as e:
        raise _agent_http(e) from e
    return _summary(convo)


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
        404: {"description": "conversation_id names an archived conversation or not yours"},
        409: {"description": "Assistant off, or a reply is already in progress"},
        422: {"description": "Empty message, a malformed conversation_id, or a rejected image"},
        429: {"description": "The assistant is busy"},
        503: {"description": "The assistant is not configured"},
    },
    summary="Send a message to the assistant",
)
async def send_message(user: BrowserUserDep, request: Request) -> StreamingResponse:
    """Multipart form: ``content`` (text), optional ``screen`` (what the owner is
    looking at), optional ``conversation_id``, and up to 4 ``images`` (JPEG, PNG, or
    WebP, 5 MB each). Images are re-encoded in memory for this turn and never stored.

    Without ``conversation_id`` the message continues your newest unarchived
    conversation if its last message is under 2 hours old, and otherwise starts a new
    one. With one, it continues that conversation, or starts it under that id if there
    is none yet. The final ``done`` event carries ``message_id``, ``conversation_id``,
    and ``pending_change_ids``."""
    form = await request.form(
        max_files=image_service.MAX_IMAGES + 1,
        max_fields=10,
        max_part_size=image_service.MAX_IMAGE_BYTES + 1024,
    )
    content = form.get("content") or ""
    screen = form.get("screen") or None
    raw_id = form.get("conversation_id") or None
    files = [f for f in form.getlist("images") if not isinstance(f, str)]
    if not isinstance(content, str) or not (screen is None or isinstance(screen, str)):
        raise HTTPException(422, "content and screen must be text")
    try:
        conversation_id = UUID(raw_id) if isinstance(raw_id, str) else None
    except ValueError:
        raise HTTPException(422, "conversation_id must be a UUID") from None
    if raw_id is not None and not isinstance(raw_id, str):
        raise HTTPException(422, "conversation_id must be a UUID")
    raw = [await f.read(image_service.MAX_IMAGE_BYTES + 1) for f in files]
    try:
        normalized = await asyncio.to_thread(image_service.normalize_all, raw)
    except image_service.ImageRejectedError as e:
        raise HTTPException(422, str(e)) from e
    turns = _turns(request)
    try:
        turn = await turns.admit(
            user,
            content,
            images=normalized,
            screen=(screen or "")[:80] or None,
            conversation_id=conversation_id,
        )
    except AgentError as e:
        raise _agent_http(e) from e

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
    uses_model: bool = Field(description="It sends what it reads to the owner's AI provider.")
    schedule_only: bool = Field(description="It runs once a day only; trigger is schedule.")
    instructions: str | None = Field(
        description="What the owner told this agent, on top of How I work. null: it takes none."
    )
    last_run_at: str | None


class BackgroundAgentPatch(BaseModel):
    enabled: bool | None = None
    mode: Literal["propose", "auto", "autonomous"] | None = None
    trigger: Literal["save", "schedule"] | None = None
    hour: int | None = Field(default=None, ge=0, le=23)
    instructions: str | None = Field(default=None, max_length=4000)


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
    summary="Turn a background agent on or off, or change its mode, when it runs, or "
    "its instructions",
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
            instructions=body.instructions,
        )
    except KeyError as e:
        raise HTTPException(404, "No such agent") from e
    await request.app.state.background.refresh(user.workspace_id)
    agents = await background.list_agents(container, user.workspace_id)
    return next(a for a in agents if a["key"] == key)


class AgentRunOut(BaseModel):
    proposed: int
    applied: int
    skipped: Literal["off", "no_key", "failed", "bulk", "review_full"] | None = Field(
        default=None,
        description="Why it did not look: it is off, no AI key, the provider did not answer, "
        "the new items were a bulk add, or its proposals already fill Review.",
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
    summary="Undo an applied change",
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
