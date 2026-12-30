"""FastAPI application factory.

``create_app(container)`` takes a fully built container, so tests inject fakes.
The module-level ``app`` (for uvicorn) builds one from environment settings.
"""

from __future__ import annotations

import asyncio
import contextvars
from contextlib import asynccontextmanager
from typing import Any

import structlog
from fastapi import FastAPI, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from slate.config import Settings
from slate.container import Container, build_container
from slate.logging import configure_logging
from slate.routers import access, agent, api, audit, auth, calendars, health, oauth, push
from slate.services import agent as agent_service
from slate.web.serve import mount_frontend

DESCRIPTION = """\
Slate's JSON API. Every record belongs to your workspace; ids are UUIDs, and task
routes also accept keys such as `SLT-12`. Another workspace's id answers 404.

**Authentication.** Browsers use the session cookie set at sign-in. Scripts send
`Authorization: Bearer <key>` with a **REST** key from Settings → API keys (use
*Authorize* above). Keys act as you, in your workspace, and revoking one takes
effect on the next request. Keys cannot manage keys, change settings, change the
assistant, or apply Pending changes: those need a browser session.

**MCP.** AI clients connect to `/mcp` (Streamable HTTP) by signing in with OAuth
(claude.ai, the Claude apps, Claude Code) or with an **MCP** key. Both work only
there, and REST keys are refused there.
The MCP tools are the same 13 the sidebar assistant uses.

**Modes.** Writes from the assistant follow your workspace's Agent mode, and each
MCP client follows its own mode (`/api/mcp-agents`): `ask_first` stores them as
Pending changes for you to apply, `apply_small` runs easy-to-undo ones at once, and
`apply_everything` runs them all at once. Moving an item to the Trash is a small
change, with an Undo; deleting a project, area, label, comment, or calendar event
always waits for you.
"""


log = structlog.get_logger(__name__)


class LazyMCP:
    """Builds the MCP app on the first /mcp request and runs its session manager
    until the application's lifespan ends.

    fastmcp and mcp take seconds of CPU to import on the Box, longer than a deploy
    waits for the port, so startup does not load them. (As in accanto.)
    """

    def __init__(self, container: Container) -> None:
        self.container = container
        self._ready: asyncio.Future | None = None
        self._runner: asyncio.Task | None = None
        self._stop: asyncio.Event | None = None

    @asynccontextmanager
    async def serving(self):  # noqa: ANN201
        self._stop = asyncio.Event()
        try:
            yield
        finally:
            self._stop.set()
            if self._runner is not None:
                await self._runner
            self._ready = self._runner = self._stop = None

    async def app(self) -> Any:
        if self._stop is None:
            raise RuntimeError("The MCP app runs only within the app lifespan.")
        if self._ready is None:
            self._ready = asyncio.get_running_loop().create_future()
            self._runner = asyncio.create_task(
                self._run(self._ready, self._stop), context=contextvars.Context()
            )
        # Shielded: a cancelled first request must not fail the requests after it.
        return await asyncio.shield(self._ready)

    async def _run(self, ready: asyncio.Future, stop: asyncio.Event) -> None:
        try:
            from slate.mcp_server import create_mcp_app

            mcp = create_mcp_app(self.container)
            async with mcp.router.lifespan_context(mcp):
                ready.set_result(mcp)
                await stop.wait()
        except Exception as error:
            if ready.done():
                raise
            ready.set_exception(error)
        finally:
            if not ready.done():
                ready.cancel()


class MountMCP:
    """Sends exactly /mcp to the MCP app ahead of routing (a Mount redirects bare /mcp)."""

    def __init__(self, app: Any, mcp: LazyMCP) -> None:
        self.app, self.mcp = app, mcp

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] == "http" and scope["path"].rstrip("/") == "/mcp":
            await (await self.mcp.app())(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _import_mcp() -> None:
    import slate.mcp_server  # noqa: F401


async def _warm_agent() -> None:
    try:
        await asyncio.to_thread(agent_service.warm)
        # The first /mcp request builds the MCP app on the event loop; with the modules
        # already imported here, off the loop, it no longer stalls every other request.
        await asyncio.to_thread(_import_mcp)
    except Exception as e:  # warming is best effort; a reply imports it anyway
        log.warning("agent_warm_failed", error=type(e).__name__)


def create_app(container: Container, *, serve_frontend: bool = True) -> FastAPI:
    from slate.services.background import BackgroundRunner
    from slate.services.calendars import CalendarSync
    from slate.services.reminders import ReminderRunner

    mcp = LazyMCP(container)
    runner = BackgroundRunner(container)
    reminders = ReminderRunner(container)
    pusher = CalendarSync(container)

    def after_background_run() -> None:
        # Background agents' own writes can move a timed item too.
        reminders.wake()
        pusher.wake()

    runner.on_ran = after_background_run

    def after_write() -> None:
        reminders.wake()
        pusher.wake()
        runner.wake()

    container.on_write = after_write
    container.refresh_background = runner.refresh

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        for step in container.startup:
            await step(container)
        warming = asyncio.create_task(_warm_agent())
        runner.start()
        reminders.start()
        pusher.start()
        async with mcp.serving():
            yield
        warming.cancel()
        await runner.stop()
        await reminders.stop()
        await pusher.stop()
        for step in container.shutdown:
            await step()

    app = FastAPI(
        title="Slate",
        description=DESCRIPTION,
        version="0.1.0",
        lifespan=lifespan,
    )
    app.state.container = container
    app.state.agent_turns = agent_service.AgentTurns(container)
    app.state.background = runner
    app.state.reminders = reminders
    app.state.calendar_pusher = pusher

    @app.middleware("http")
    async def wake_background_agents(request: Request, call_next):  # noqa: ANN001, ANN202
        # Background agents run shortly after the owner's items change, never on a timer.
        # Reminders read their schedule again after any write that may move a timed
        # item, while the database is still awake from it.
        response = await call_next(request)
        path = request.url.path
        if (
            request.method in ("POST", "PUT", "PATCH", "DELETE")
            and response.status_code < 400
            and (path.startswith("/api/") or path == "/mcp")
            # Reads that happen to be POSTs: the quick-add preview runs on every pause
            # in typing and must not set off a calendar sync and an agent pass. The
            # calendar's own check and sync run the sync themselves; waking here would
            # open the database every minute the calendar is open. Access requests come
            # from signed-out visitors and touch no workspace.
            and not path.startswith(
                (
                    "/api/access-requests",
                    "/api/push",
                    "/api/parse",
                    "/api/calendar/check",
                    "/api/calendar/sync",
                )
            )
        ):
            reminders.wake()
            pusher.wake()
            if request.method != "PUT" and not path.startswith(
                ("/api/agents", "/api/pending-changes")
            ):
                runner.wake()
        return response

    @app.middleware("http")
    async def same_origin_writes(request: Request, call_next):  # noqa: ANN001, ANN202
        # Cookie-authenticated writes must come from our own pages (CSRF). Bearer
        # requests carry no ambient credentials, so they are exempt, as is the OAuth
        # token endpoint, which reads no cookies.
        if (
            request.method not in ("GET", "HEAD", "OPTIONS")
            and not request.headers.get("authorization")
            and request.url.path != "/oauth/token"
        ):
            origin = request.headers.get("origin")
            if origin and origin.rstrip("/") != str(request.base_url).rstrip("/"):
                host = request.headers.get("host", "")
                if origin.split("://", 1)[-1] != host:
                    return JSONResponse({"detail": "Cross-origin request refused"}, 403)
        return await call_next(request)

    app.include_router(health.router)
    app.include_router(auth.router)
    app.include_router(oauth.router)
    app.include_router(api.router)
    app.include_router(agent.router)
    app.include_router(audit.router)
    app.include_router(push.router)
    app.include_router(access.router)
    app.include_router(calendars.router)
    app.add_middleware(MountMCP, mcp=mcp)
    # Outermost, so pages, the app's script, JSON, and MCP answers all go out compressed.
    # Starlette leaves event streams alone, so the assistant's reply still arrives as it
    # is written.
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    if serve_frontend:
        mount_frontend(app)
    return app


def _from_env() -> FastAPI:
    settings = Settings()
    configure_logging(settings)
    return create_app(build_container(settings))


app = _from_env()
