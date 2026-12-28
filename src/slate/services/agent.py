"""Sidebar assistant turns: admit, stream, settle.

``admit`` checks everything before the first byte: the assistant is on, one
reply per user at a time, the process-wide reply limit, and the conversation.
It stores the owner's message at once, in the conversation the send names or the
one the resume rule picks (``slate.conversations``). ``stream`` runs the agent with the
model injected and yields SSE frames; each tool call opens its own short unit
of work. ``settle`` stores the reply.

Logs hold tool names, timings, token counts, and error codes only: never
prompts, replies, task text, or images.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import time
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from uuid import UUID

import structlog

from slate import audit
from slate.agents.model import STUB, AgentUnavailableError, resolve_model, stub_allowed
from slate.conversations import resume_target, title_for
from slate.domain import AgentConversation, AgentMessage
from slate.services.tasks import TaskService
from slate.services.tools import ToolContext, call_tool, pending_json

# pydantic-ai is imported where a reply runs, not at startup: it takes seconds of
# CPU on the Box, longer than a deploy waits for the port. ``warm`` loads it in a
# thread once the app is serving, so the first reply does not wait for it.

if TYPE_CHECKING:
    from pydantic_ai.messages import ModelMessage

    from slate.auth import User
    from slate.container import Container

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
log = structlog.get_logger(__name__)

REQUEST_LIMIT = 12
REPLY_TIMEOUT = 120.0
HEARTBEAT = 15.0
MAX_MESSAGE = 200_000  # pasted exports can be long
HISTORY_TURNS = 10
CONCURRENT_REPLIES = 2


class AgentError(Exception):
    """Refused before streaming; routers map ``status`` to HTTP."""

    def __init__(self, code: str, message: str, status: int) -> None:
        self.code, self.message, self.status = code, message, status
        super().__init__(message)


def sse(name: str, data: dict) -> str:
    return f"event: {name}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


CONVERSATION_NOT_FOUND = ("conversation_not_found", "That conversation is not there.", 404)


@dataclass
class Turn:
    user: User
    content: str
    conversation_id: UUID
    images: list[bytes] = field(default_factory=list)
    screen: str | None = None
    deps: dict[str, Any] = field(default_factory=dict)
    history: list[ModelMessage] = field(default_factory=list)
    model: Any = None


class AgentTurns:
    """One per app: holds in-flight users and the reply limit."""

    def __init__(self, container: Container) -> None:
        self.c = container
        self.in_flight: set[Any] = set()
        self.replies = asyncio.Semaphore(CONCURRENT_REPLIES)
        self._agent: Any = None

    @property
    def agent(self) -> Any:
        if self._agent is None:
            from slate.agents.sidebar import build_sidebar_agent

            self._agent = build_sidebar_agent()
        return self._agent

    async def model(self, user: User) -> Any:
        """The model for this user's turn: their own key, or the stub in tests."""
        if self.c.agent_model.strip() == STUB:
            if not stub_allowed(self.c.public_url):
                raise AgentError(
                    "agent_unavailable", "The test model is off on a public site.", 503
                )
            from slate.agents.model import stub_model

            return stub_model()
        from slate.services.model_keys import config_for, required

        config = await config_for(self.c, user.id)
        if config is None:
            e = required()
            raise AgentError(e.code, e.message, e.status)
        try:
            return resolve_model(config)
        except AgentUnavailableError as e:
            raise AgentError("agent_unavailable", str(e), 503) from None

    async def admit(
        self,
        user: User,
        content: str,
        *,
        images: list[bytes],
        screen: str | None,
        conversation_id: UUID | None = None,
    ) -> Turn:
        content = content.strip()
        if not content and not images:
            raise AgentError("empty_message", "Write a message first.", 422)
        if len(content) > MAX_MESSAGE:
            raise AgentError("message_too_long", "That message is too long.", 422)
        model = await self.model(user)
        if user.id in self.in_flight:
            raise AgentError("reply_in_progress", "Wait for the current reply to finish.", 409)
        if self.replies.locked():
            raise AgentError("agent_busy", "The assistant is busy. Try again in a moment.", 429)
        self.in_flight.add(user.id)
        try:
            turn = await self._admit(user, content, images, screen, conversation_id)
            turn.model = model
            return turn
        except BaseException:
            self.in_flight.discard(user.id)
            raise

    async def _admit(
        self,
        user: User,
        content: str,
        images: list[bytes],
        screen: str | None,
        conversation_id: UUID | None,
    ) -> Turn:
        now = self.c.clock.now()
        async with self.c.uow_factory(user.workspace_id) as uow:
            settings = await uow.settings.get()
            if not settings.agent_enabled:
                raise AgentError("agent_disabled", "Turn on the assistant in Settings.", 409)
            if conversation_id is not None:
                convo = await uow.agent_conversations.get(conversation_id)
                if convo is not None and (
                    convo.user_id != user.id or convo.archived_at is not None
                ):
                    raise AgentError(*CONVERSATION_NOT_FOUND)
            else:
                convo = resume_target(await uow.agent_conversations.list_for_user(user.id), now)
            if convo is None:
                new = AgentConversation(user_id=user.id, title=title_for(content, len(images)))
                if conversation_id is not None:
                    new.id = conversation_id
                try:
                    convo = await uow.agent_conversations.add(new)
                except ValueError:  # the id is someone else's, in another workspace
                    raise AgentError(*CONVERSATION_NOT_FOUND) from None
            messages = await uow.agent_messages.list_for_conversation(convo.id)
            await uow.agent_messages.add(
                AgentMessage(
                    user_id=user.id,
                    conversation_id=convo.id,
                    role="owner",
                    content=content,
                    image_count=len(images),
                )
            )
            convo.last_message_at = now
            await uow.agent_conversations.update(convo)
            today = await TaskService(uow, self.c.clock).today()
            await uow.commit()
        return Turn(
            user=user,
            content=content,
            conversation_id=convo.id,
            images=images,
            screen=screen,
            deps={
                "user_name": user.name,
                "timezone": settings.timezone,
                "today": today,
                "mode": str(settings.agent_mode),
                "how_i_work": settings.agent_instructions,
            },
            history=_history(messages),
        )

    def release(self, turn: Turn) -> None:
        self.in_flight.discard(turn.user.id)

    async def stream(self, turn: Turn) -> AsyncIterator[str]:
        queue: asyncio.Queue[str | None] = asyncio.Queue()
        producer = asyncio.create_task(self._produce(turn, queue))
        try:
            while True:
                try:
                    frame = await asyncio.wait_for(queue.get(), timeout=HEARTBEAT)
                except TimeoutError:
                    yield ": ping\n\n"
                    continue
                if frame is None:
                    return
                yield frame
        finally:
            producer.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await producer

    async def _produce(self, turn: Turn, queue: asyncio.Queue) -> None:
        started = time.perf_counter()
        try:
            async with self.replies:
                text, pending, usage = await self._run(turn, queue)
            async with self.c.uow_factory(turn.user.workspace_id) as uow:
                saved = await uow.agent_messages.add(
                    AgentMessage(
                        user_id=turn.user.id,
                        conversation_id=turn.conversation_id,
                        role="agent",
                        content=text,
                        pending_change_ids=pending,
                    )
                )
                convo = await uow.agent_conversations.get(turn.conversation_id)
                if convo is not None:
                    convo.last_message_at = saved.created_at
                    await uow.agent_conversations.update(convo)
                await uow.commit()
            await queue.put(
                sse(
                    "done",
                    {
                        "message_id": str(saved.id),
                        "conversation_id": str(turn.conversation_id),
                        "pending_change_ids": pending,
                    },
                )
            )
            log.info(
                "agent_turn",
                outcome="success",
                ms=round((time.perf_counter() - started) * 1000),
                **usage,
            )
        except AgentError as e:
            log.warning("agent_turn", outcome="failure", code=e.code)
            await queue.put(sse("error", {"code": e.code, "message": e.message}))
        except asyncio.CancelledError:
            log.info("agent_turn", outcome="stopped")
            raise
        except Exception as e:
            log.warning("agent_turn", outcome="failure", error=type(e).__name__)
            await queue.put(
                sse(
                    "error",
                    {"code": "internal_error", "message": "The reply did not come through."},
                )
            )
        finally:
            await queue.put(None)

    async def _run(self, turn: Turn, queue: asyncio.Queue) -> tuple[str, list[str], dict]:
        pending: list[str] = []
        ctx = ToolContext(self.c.uow_factory, self.c.clock, turn.user, "agent", container=self.c)
        # Everything one reply writes is one group in the audit log.
        actor = audit.AuditContext(audit.ASSISTANT, audit.ASSISTANT_NAME, "agent")

        async def call(name: str, arguments: dict) -> dict:
            await queue.put(sse("tool", {"name": name, "status": "started"}))
            started = time.perf_counter()
            try:
                with audit.acting_as(actor):
                    result = await call_tool(ctx, name, arguments)
            except Exception:
                log.info("agent_tool", tool=name, outcome="rejected")
                await queue.put(sse("tool", {"name": name, "status": "failed"}))
                raise
            log.info("agent_tool", tool=name, ms=round((time.perf_counter() - started) * 1000))
            payload = result.model_dump(mode="json")
            await queue.put(sse("tool", {"name": name, "status": "done"}))
            # Drafts to answer, and what ran with its Undo: both stay with the reply.
            async with self.c.uow_factory(turn.user.workspace_id) as uow:
                for pid in payload.get("pending_change_ids", []):
                    p = await uow.pending_changes.get(UUID(pid))
                    if p is not None:
                        if pid not in pending:
                            pending.append(pid)
                        await queue.put(sse("pending_change", pending_json(p)))
            if payload.get("outcome") == "applied":
                await queue.put(
                    sse(
                        "applied",
                        {
                            "tool": name,
                            "summary": payload["summary"]["untrusted"],
                            "tasks": payload.get("tasks", []),
                        },
                    )
                )
            return payload

        from pydantic_ai import UsageLimits
        from pydantic_ai.exceptions import UsageLimitExceeded
        from pydantic_ai.messages import BinaryContent
        from pydantic_ai.run import AgentRunResultEvent

        from slate.agents.sidebar import SidebarDeps

        deps = SidebarDeps(**turn.deps, call=call, screen=turn.screen, image_count=len(turn.images))
        prompt: list[Any] = [turn.content or "Please look at the attached image(s)."]
        prompt += [BinaryContent(data=img, media_type="image/jpeg") for img in turn.images]
        text: str | None = None
        usage: dict = {}
        try:
            async with (
                asyncio.timeout(REPLY_TIMEOUT),
                self.agent.run_stream_events(
                    prompt,
                    deps=deps,
                    message_history=turn.history,
                    model=turn.model,
                    usage_limits=UsageLimits(request_limit=REQUEST_LIMIT),
                ) as events,
            ):
                async for event in events:
                    delta = _text_of(event)
                    if delta:
                        await queue.put(sse("delta", {"text": delta}))
                    elif isinstance(event, AgentRunResultEvent):
                        text = str(event.result.output)
                        u = event.result.usage
                        usage = {
                            "requests": u.requests,
                            "input_tokens": u.input_tokens,
                            "output_tokens": u.output_tokens,
                        }
        except TimeoutError:
            raise AgentError("timeout", "The reply took too long. Try again.", 504) from None
        except UsageLimitExceeded:
            raise AgentError(
                "too_many_steps", "That needed too many steps. Try a narrower request.", 422
            ) from None
        except Exception as e:
            status = getattr(e, "status_code", None)
            log.warning("agent_model_failed", error=type(e).__name__, status=status)
            raise AgentError("upstream_error", provider_said(status), 502) from None
        if text is None:
            raise AgentError("upstream_error", "The model did not answer.", 502)
        return text, pending, usage


class Conversations:
    """A user's conversations: list, read, rename, archive. Kept until archived;
    archiving hides one from the list and deletes nothing."""

    def __init__(self, container: Container) -> None:
        self.c = container

    async def listing(self, user: User) -> tuple[list[AgentConversation], UUID | None]:
        """Unarchived, newest first, and the one a send without an id would continue."""
        async with self.c.uow_factory(user.workspace_id) as uow:
            found = await uow.agent_conversations.list_for_user(user.id)
        resume = resume_target(found, self.c.clock.now())
        return found, resume.id if resume else None

    async def _mine(self, uow: Any, user: User, id: UUID) -> AgentConversation:
        convo = await uow.agent_conversations.get(id)
        if convo is None or convo.user_id != user.id:
            raise AgentError(*CONVERSATION_NOT_FOUND)
        return convo

    async def read(self, user: User, id: UUID) -> tuple[AgentConversation, list[AgentMessage]]:
        async with self.c.uow_factory(user.workspace_id) as uow:
            convo = await self._mine(uow, user, id)
            return convo, await uow.agent_messages.list_for_conversation(id)

    async def change(
        self, user: User, id: UUID, *, title: str | None, archived: bool | None
    ) -> AgentConversation:
        async with self.c.uow_factory(user.workspace_id) as uow:
            convo = await self._mine(uow, user, id)
            if title is not None:
                convo.title = title
            if archived is not None and archived != (convo.archived_at is not None):
                convo.archived_at = self.c.clock.now() if archived else None
            await uow.agent_conversations.update(convo)
            await uow.commit()
            return convo


def provider_said(status: object) -> str:
    """What to tell the owner when their AI provider refuses a call: the HTTP status
    says whether the key, the balance, the model name, or the moment is the problem."""
    if status in (401, 403):
        return "Your AI provider refused the key. Check it in Settings → Agents."
    if status == 402:
        return "Your AI provider says the account is out of credit."
    if status == 404:
        return "Your AI provider does not know that model. Check its name in Settings → Agents."
    if status == 429:
        return "Your AI provider is limiting requests right now. Try again in a minute."
    return "The model did not answer."


def _history(messages: list[AgentMessage]) -> list[ModelMessage]:
    """Earlier turns as plain text: an owner message and the reply that answered it."""
    from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart

    pairs: list[tuple[AgentMessage, AgentMessage]] = []
    for prev, cur in zip(messages, messages[1:], strict=False):
        if prev.role == "owner" and cur.role == "agent":
            pairs.append((prev, cur))
    out: list[ModelMessage] = []
    for owner, agent in pairs[-HISTORY_TURNS:]:
        note = f"\n[{owner.image_count} image(s) were attached]" if owner.image_count else ""
        out.append(ModelRequest(parts=[UserPromptPart(content=owner.content + note)]))
        out.append(ModelResponse(parts=[TextPart(content=agent.content)]))
    return out


def _text_of(event: Any) -> str:
    from pydantic_ai.messages import PartDeltaEvent, PartStartEvent, TextPart, TextPartDelta

    if isinstance(event, PartStartEvent) and isinstance(event.part, TextPart):
        return event.part.content
    if isinstance(event, PartDeltaEvent) and isinstance(event.delta, TextPartDelta):
        return event.delta.content_delta
    return ""


def warm() -> None:
    """Import what a reply needs (run in a thread after startup)."""
    from slate.agents.sidebar import build_sidebar_agent

    build_sidebar_agent()
