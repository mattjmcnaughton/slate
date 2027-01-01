"""The memory fake and the SQL repositories must behave the same.

Runs against memory and SQLite always, and against Postgres when
TEST_POSTGRES_URL is set (for example postgresql+asyncpg://localhost/slate_test).
"""

from __future__ import annotations

import os
import uuid
from datetime import UTC, date, datetime, timedelta

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from slate.clock import FixedClock
from slate.db import make_engine, make_sessionmaker, run_migrations
from slate.domain import (
    AccessRequest,
    Account,
    Activity,
    ApiKey,
    ApiKeyKind,
    Area,
    CalendarAccount,
    Comment,
    Label,
    OAuthCode,
    Project,
    PushDevice,
    Task,
    TaskFilter,
    TaskStatus,
    Workspace,
    new_id,
)
from slate.models import Base, UTCDateTime
from slate.repositories.base import NotFoundError
from slate.repositories.memory import MemoryUnitOfWorkFactory
from slate.repositories.sql import SqlUnitOfWorkFactory
from slate.scheduling import Recurrence, RecurrenceMode

NOW = datetime(2026, 11, 21, 14, 0, tzinfo=UTC)

BACKENDS = ["memory", "sqlite"] + (["postgres"] if os.environ.get("TEST_POSTGRES_URL") else [])


async def new_workspace(raw, subject: str):
    """A user with their workspace; returns the workspace id."""
    async with raw() as uow:
        acct = await uow.users.record_sign_in(Account("https://iss/", subject, subject))
        ws = await uow.workspaces.add(Workspace(owner_id=acct.id))
        await uow.commit()
    return ws.id


@pytest.fixture(params=BACKENDS)
async def raw_factory(request, tmp_path):
    clock = FixedClock(NOW)
    if request.param == "memory":
        yield MemoryUnitOfWorkFactory(clock)
        return
    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'test.db'}"
        if request.param == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)
    if request.param == "postgres":
        async with engine.begin() as conn:
            # Gone from the models since 0024, it would block dropping workspaces.
            await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
            await conn.run_sync(Base.metadata.drop_all)
            await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
    # Build the schema the way production does, so model/migration drift fails here.
    await run_migrations(engine)
    yield SqlUnitOfWorkFactory(make_sessionmaker(engine), clock)
    await engine.dispose()


@pytest.fixture
async def uow_factory(raw_factory):
    ws = await new_workspace(raw_factory, "a")
    return lambda: raw_factory(ws)


async def _seed(uow):
    home = await uow.areas.add(Area(name="Home"))
    work = await uow.areas.add(Area(name="Work"))
    kitchen = await uow.projects.add(Project(name="Kitchen", area_id=home.id))
    errand = await uow.labels.add(Label(name="errand"))
    t = {}
    t["a"] = await uow.tasks.add(
        Task(
            title="Buy tiles",
            project_id=kitchen.id,
            due_date=date(2026, 11, 25),
            priority=2,
            label_ids=[errand.id],
        )
    )
    t["b"] = await uow.tasks.add(
        Task(
            title="Water plants",
            area_id=home.id,
            due_date=date(2026, 11, 21),
            recurrence=Recurrence(
                "FREQ=DAILY", RecurrenceMode.FIXED, date(2026, 11, 1), text="every day"
            ),
        )
    )
    t["c"] = await uow.tasks.add(Task(title="Inbox idea"))
    t["d"] = await uow.tasks.add(
        Task(
            title="Write report",
            area_id=work.id,
            priority=1,
            due_date=date(2026, 11, 22),
            duration_minutes=90,
        )
    )
    t["e"] = await uow.tasks.add(
        Task(title="Old thing", status=TaskStatus.DONE, project_id=kitchen.id)
    )
    t["f"] = await uow.tasks.add(
        Task(title="Measure wall", parent_id=t["a"].id, project_id=kitchen.id)
    )
    await uow.commit()
    return home, work, kitchen, errand, t


def titles(tasks):
    return [x.title for x in tasks]


async def test_round_trip_and_filters(uow_factory):
    async with uow_factory() as uow:
        home, work, kitchen, errand, t = await _seed(uow)

    async with uow_factory() as uow:
        got = await uow.tasks.get(t["b"].id)
        assert got.recurrence == t["b"].recurrence
        assert [x.duration_minutes for x in await uow.tasks.list(TaskFilter(q="report"))] == [90]
        # Tasks are numbered per workspace in creation order: SLT-1, SLT-2, ...
        assert [t[k].number for k in "abcdef"] == [1, 2, 3, 4, 5, 6]
        assert (await uow.tasks.get_by_number(2)).id == t["b"].id
        assert got.created_at == NOW
        assert (await uow.tasks.get(t["a"].id)).label_ids == [errand.id]

        # Default sort: due ascending, undated last, ties by priority then id.
        assert titles(await uow.tasks.list(TaskFilter())) == [
            "Water plants",
            "Write report",
            "Buy tiles",
            "Inbox idea",
            "Measure wall",
        ]
        assert titles(await uow.tasks.list(TaskFilter(sort="priority"))) == [
            "Write report",
            "Buy tiles",
            "Water plants",
            "Inbox idea",
            "Measure wall",
        ]
        assert titles(await uow.tasks.list(TaskFilter(sort="due", order="desc")))[:3] == [
            "Buy tiles",
            "Write report",
            "Water plants",
        ]
        # Area matches direct tasks and tasks of its projects.
        assert set(titles(await uow.tasks.list(TaskFilter(area_id=home.id)))) == {
            "Buy tiles",
            "Water plants",
            "Measure wall",
        }
        assert titles(await uow.tasks.list(TaskFilter(inbox=True))) == ["Inbox idea"]
        assert titles(await uow.tasks.list(TaskFilter(label_id=errand.id))) == ["Buy tiles"]
        assert titles(await uow.tasks.list(TaskFilter(parent_id=t["a"].id))) == ["Measure wall"]
        assert "Measure wall" not in titles(await uow.tasks.list(TaskFilter(top_level=True)))
        assert titles(await uow.tasks.list(TaskFilter(statuses=(TaskStatus.DONE,)))) == [
            "Old thing"
        ]
        assert len(await uow.tasks.list(TaskFilter(include_closed=True))) == 6
        assert titles(await uow.tasks.list(TaskFilter(recurring=True))) == ["Water plants"]
        assert titles(
            await uow.tasks.list(
                TaskFilter(due_after=date(2026, 11, 22), due_before=date(2026, 11, 25))
            )
        ) == ["Write report", "Buy tiles"]
        assert titles(await uow.tasks.list(TaskFilter(q="TILES"))) == ["Buy tiles"]


async def test_preserved_timestamps(uow_factory):
    old = datetime(2024, 3, 1, 12, tzinfo=UTC)
    async with uow_factory() as uow:
        a = await uow.tasks.add(Task(title="Old", created_at=old))
        await uow.commit()
    async with uow_factory() as uow:
        assert (await uow.tasks.get(a.id)).created_at == old


async def test_delete_cascades(uow_factory):
    async with uow_factory() as uow:
        home, work, kitchen, errand, t = await _seed(uow)
        await uow.comments.add(Comment(task_id=t["a"].id, body="hi"))
        await uow.commit()
    async with uow_factory() as uow:
        await uow.tasks.delete(t["a"].id)
        await uow.projects.delete(kitchen.id)
        await uow.labels.delete(errand.id)
        await uow.commit()
    async with uow_factory() as uow:
        assert await uow.tasks.get(t["f"].id) is None
        assert await uow.comments.list_for_task(t["a"].id) == []
        assert (await uow.tasks.get(t["e"].id)).project_id is None


async def test_updated_before_selects_tasks_nothing_has_changed_since(uow_factory):
    async with uow_factory() as uow:
        await uow.tasks.add(Task(title="Old"))
        uow.tasks.clock.advance(days=3)
        cut = uow.tasks.clock.now()
        await uow.tasks.add(Task(title="New"))
        await uow.commit()
    async with uow_factory() as uow:
        assert titles(await uow.tasks.list(TaskFilter(updated_before=cut))) == ["Old"]
        later = cut + timedelta(seconds=1)
        assert sorted(titles(await uow.tasks.list(TaskFilter(updated_before=later)))) == [
            "New",
            "Old",
        ]


async def test_a_task_id_is_taken_even_while_the_task_is_in_the_trash(uow_factory):
    async with uow_factory() as uow:
        mine = await uow.tasks.add(Task(title="Call Sam"))
        await uow.tasks.trash(mine.id)
        await uow.commit()
    async with uow_factory() as uow:
        assert await uow.tasks.get(mine.id) is None
        with pytest.raises(ValueError, match="duplicate"):
            await uow.tasks.add(Task(title="Call Sam", id=mine.id))


async def test_trash_hides_a_task_until_it_is_restored_or_deleted_for_good(uow_factory):
    async with uow_factory() as uow:
        home, work, kitchen, errand, t = await _seed(uow)
        early = await uow.tasks.add(Task(title="Order grout", parent_id=t["a"].id))
        await uow.comments.add(Comment(task_id=t["a"].id, body="hi"))
        await uow.tasks.trash(early.id)  # a subtask deleted on its own, a minute earlier
        uow.tasks.clock.advance(minutes=1)
        await uow.tasks.trash(t["a"].id)  # takes its other subtask, f, with it
        await uow.tasks.trash(t["e"].id)  # a done task
        await uow.commit()
    async with uow_factory() as uow:
        assert await uow.tasks.get(t["a"].id) is None
        assert await uow.tasks.get_by_number(t["a"].number) is None
        live = await uow.tasks.list(TaskFilter(include_closed=True))
        assert sorted(titles(live)) == ["Inbox idea", "Water plants", "Write report"]
        binned = await uow.tasks.list(TaskFilter(trashed=True))
        assert {x.title: x.deleted_at for x in binned} == {
            "Order grout": NOW,
            "Buy tiles": NOW + timedelta(minutes=1),
            "Measure wall": NOW + timedelta(minutes=1),
            "Old thing": NOW + timedelta(minutes=1),
        }
        with pytest.raises(NotFoundError):
            await uow.tasks.update(t["a"])
        with pytest.raises(NotFoundError):
            await uow.tasks.trash(t["a"].id)
        with pytest.raises(NotFoundError):
            await uow.tasks.restore(t["c"].id)  # never deleted

        back = await uow.tasks.restore(t["a"].id)
        assert (back.deleted_at, back.label_ids, back.number) == (
            None,
            [errand.id],
            t["a"].number,
        )
        await uow.commit()
    async with uow_factory() as uow:
        # What went in with it comes back with it; what was deleted before it does not.
        assert (await uow.tasks.get(t["f"].id)).parent_id == t["a"].id
        assert await uow.tasks.get(early.id) is None
        assert [c.body for c in await uow.comments.list_for_task(t["a"].id)] == ["hi"]
        assert [c.body for c in await uow.comments.list_all()] == ["hi"]
        await uow.tasks.delete(early.id)
        await uow.tasks.delete(t["e"].id)
        await uow.commit()
    async with uow_factory() as uow:
        assert await uow.tasks.list(TaskFilter(trashed=True)) == []
        with pytest.raises(NotFoundError):
            await uow.tasks.restore(early.id)


async def test_archiving_hides_items_until_their_home_is_named_or_unarchived(uow_factory):
    async with uow_factory() as uow:
        home, work, kitchen, errand, t = await _seed(uow)
        kitchen.archived_at = NOW
        await uow.projects.update(kitchen)
        await uow.commit()
    async with uow_factory() as uow:
        assert (await uow.projects.get(kitchen.id)).archived_at == NOW
        assert sorted(titles(await uow.tasks.list(TaskFilter()))) == [
            "Inbox idea",
            "Water plants",
            "Write report",
        ]
        # Naming the project, a parent, or the area still reaches its items.
        named = await uow.tasks.list(TaskFilter(project_id=kitchen.id))
        assert sorted(titles(named)) == ["Buy tiles", "Measure wall"]
        assert titles(await uow.tasks.list(TaskFilter(parent_id=t["a"].id))) == ["Measure wall"]
        assert sorted(titles(await uow.tasks.list(TaskFilter(area_id=home.id)))) == [
            "Buy tiles",
            "Measure wall",
            "Water plants",
        ]
        every = await uow.tasks.list(TaskFilter(include_archived=True, include_closed=True))
        assert len(every) == 6

        # An archived area hides its own items and its projects' items; the project
        # itself is no longer archived, and stays that way when the area comes back.
        kitchen = await uow.projects.get(kitchen.id)
        kitchen.archived_at = None
        await uow.projects.update(kitchen)
        home.archived_at = NOW
        await uow.areas.update(home)
        await uow.commit()
    async with uow_factory() as uow:
        assert (await uow.areas.get(home.id)).archived_at == NOW
        assert sorted(titles(await uow.tasks.list(TaskFilter()))) == [
            "Inbox idea",
            "Write report",
        ]
        assert sorted(titles(await uow.tasks.list(TaskFilter(area_id=home.id)))) == [
            "Buy tiles",
            "Measure wall",
            "Water plants",
        ]
        home.archived_at = None
        await uow.areas.update(home)
        await uow.commit()
    async with uow_factory() as uow:
        assert len(await uow.tasks.list(TaskFilter())) == 5


async def test_settings(uow_factory):
    async with uow_factory() as uow:
        s = await uow.settings.get()
        assert s.timezone == "America/New_York"
        assert s.projects_by_area is True
        s.timezone = "Europe/Rome"
        s.projects_by_area = False
        await uow.settings.save(s)
        await uow.commit()
    async with uow_factory() as uow:
        s = await uow.settings.get()
        assert (s.timezone, s.projects_by_area) == ("Europe/Rome", False)


async def test_workspaces_are_isolated(raw_factory):
    """Workspace B can neither see nor change nor link to workspace A's rows."""
    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    async with raw_factory(ws_a) as uow:
        home, work, kitchen, errand, t = await _seed(uow)
        await uow.commit()

    async with raw_factory(ws_b) as uow:
        assert await uow.areas.list() == [] and await uow.projects.list() == []
        assert await uow.labels.list() == []
        assert await uow.tasks.list(TaskFilter(include_closed=True)) == []
        assert await uow.tasks.get(t["a"].id) is None
        assert await uow.projects.get(kitchen.id) is None
        # B's numbering starts at 1 too.
        mine = await uow.tasks.add(Task(title="Mine"))
        assert mine.number == 1
        with pytest.raises(NotFoundError):
            await uow.tasks.delete(t["a"].id)
        with pytest.raises(NotFoundError):
            await uow.projects.update(kitchen)
        await uow.commit()

    async with raw_factory(ws_a) as uow:
        assert (await uow.tasks.get(t["a"].id)).title == "Buy tiles"
        assert (await uow.settings.get()).timezone == "America/New_York"


async def test_database_refuses_cross_workspace_links(raw_factory):
    """Even past the services, a row cannot point into another workspace."""
    if isinstance(raw_factory, MemoryUnitOfWorkFactory):
        pytest.skip("the composite foreign keys live in SQL")
    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    async with raw_factory(ws_a) as uow:
        project = await uow.projects.add(Project(name="A's"))
        await uow.commit()
    async with raw_factory(ws_b) as uow:
        with pytest.raises((ValueError, IntegrityError)):
            await uow.tasks.add(Task(title="sneaky", project_id=project.id))
            await uow.commit()


async def test_agent_settings_pending_changes_and_messages(raw_factory):
    from slate.domain import (
        AgentConversation,
        AgentMessage,
        AgentMode,
        PendingChange,
        PendingStatus,
    )

    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    async with raw_factory() as uow:
        owner = (await uow.workspaces.get(ws_a)).owner_id
    async with raw_factory(ws_a) as uow:
        s = await uow.settings.get()
        assert (s.agent_enabled, s.agent_mode, s.agent_instructions) == (False, "ask_first", "")
        s.agent_enabled, s.agent_mode, s.agent_instructions = (
            True,
            AgentMode.APPLY_EVERYTHING,
            "Be brief",
        )
        assert s.planning == {}
        s.planning = {"day_start": "07:00:00", "unavailable": [{"label": "Work", "days": [0]}]}
        await uow.settings.save(s)
        p = await uow.pending_changes.add(
            PendingChange(
                tool="save_tasks",
                input={"tasks": [{"title": "x"}]},
                summary="New task: x",
                origin="mcp",
                created_by=owner,
            )
        )
        convo = await uow.agent_conversations.add(AgentConversation(user_id=owner, title="hi"))
        await uow.agent_messages.add(
            AgentMessage(user_id=owner, conversation_id=convo.id, role="owner", content="hi")
        )
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        s = await uow.settings.get()
        assert (s.agent_enabled, s.agent_mode, s.agent_instructions) == (
            True,
            "apply_everything",
            "Be brief",
        )
        assert s.planning["unavailable"] == [{"label": "Work", "days": [0]}]
        got = await uow.pending_changes.get(p.id)
        assert got.input == {"tasks": [{"title": "x"}]} and got.status == PendingStatus.PENDING
        got.status, got.result = PendingStatus.APPLIED, {"ok": 1}
        assert await uow.pending_changes.resolve(got) is True
        assert await uow.pending_changes.resolve(got) is False  # only once
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        assert await uow.pending_changes.list(PendingStatus.PENDING) == []
        [done] = await uow.pending_changes.list()
        assert (done.status, done.result, done.resolved_at) == ("applied", {"ok": 1}, NOW)
        messages = await uow.agent_messages.list_for_conversation(convo.id)
        assert [m.content for m in messages] == ["hi"]
    async with raw_factory(ws_b) as uow:
        assert await uow.pending_changes.get(p.id) is None
        assert await uow.agent_messages.list_for_conversation(convo.id) == []
        assert (await uow.settings.get()).agent_enabled is False

    # forget: what the assistant and MCP clients did, applied or undone, once it is old.
    month = timedelta(days=30)
    rows = [
        ("mcp", PendingStatus.APPLIED, NOW - month - timedelta(days=1)),
        ("agent", PendingStatus.UNDONE, NOW - month - timedelta(days=1)),
        ("triage", PendingStatus.APPLIED, NOW - month - timedelta(days=1)),
        ("mcp", PendingStatus.DISMISSED, NOW - month - timedelta(days=1)),
        ("mcp", PendingStatus.APPLIED, NOW - month + timedelta(days=1)),
        ("agent", PendingStatus.PENDING, None),
    ]
    for ws in (ws_a, ws_b):
        async with raw_factory(ws) as uow:
            for origin, status, at in rows:
                await uow.pending_changes.add(
                    PendingChange("save_tasks", {}, origin, origin, owner, status, resolved_at=at)
                )
            await uow.commit()
    async with raw_factory(ws_a) as uow:
        await uow.pending_changes.forget(NOW - month)
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        left = [(x.origin, x.status) for x in await uow.pending_changes.list() if x.id != p.id]
        assert sorted(left) == [
            ("agent", "pending"),
            ("mcp", "applied"),
            ("mcp", "dismissed"),
            ("triage", "applied"),
        ]
    async with raw_factory(ws_b) as uow:
        assert len(await uow.pending_changes.list()) == len(rows)


async def test_agent_conversations(raw_factory):
    """Newest first, unarchived only, counted; per workspace; ids unique everywhere."""
    from slate.domain import AgentConversation, AgentMessage

    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    async with raw_factory() as uow:
        me = (await uow.workspaces.get(ws_a)).owner_id
        you = (await uow.workspaces.get(ws_b)).owner_id
    hour = timedelta(hours=1)
    async with raw_factory(ws_a) as uow:
        old = await uow.agent_conversations.add(
            AgentConversation(user_id=me, title="Old", created_at=NOW - 3 * hour)
        )
        new = await uow.agent_conversations.add(AgentConversation(user_id=me, title="New"))
        gone = await uow.agent_conversations.add(AgentConversation(user_id=me, title="Gone"))
        assert (old.created_at, old.last_message_at) == (NOW - 3 * hour, NOW - 3 * hour)
        assert (new.created_at, new.last_message_at, new.message_count) == (NOW, NOW, 0)
        for i, (convo, role) in enumerate([(old, "owner"), (old, "agent"), (new, "owner")]):
            await uow.agent_messages.add(
                AgentMessage(
                    user_id=me,
                    conversation_id=convo.id,
                    role=role,
                    content=str(i),
                    created_at=NOW - 3 * hour + i * hour,
                )
            )
        new.last_message_at = NOW - hour
        await uow.agent_conversations.update(new)
        gone.archived_at = NOW
        await uow.agent_conversations.update(gone)
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        listed = await uow.agent_conversations.list_for_user(me)
        assert [(c.title, c.message_count) for c in listed] == [("New", 1), ("Old", 2)]
        assert listed[0].last_message_at == NOW - hour
        assert await uow.agent_conversations.list_for_user(you) == []
        got = await uow.agent_conversations.get(gone.id)
        assert got is not None and got.archived_at == NOW and got.message_count == 0
        got.archived_at, got.title = None, "Back"
        await uow.agent_conversations.update(got)
        await uow.commit()
        messages = await uow.agent_messages.list_for_conversation(old.id)
        assert [(m.content, m.role, m.conversation_id) for m in messages] == [
            ("0", "owner", old.id),
            ("1", "agent", old.id),
        ]
    async with raw_factory(ws_a) as uow:
        listed = await uow.agent_conversations.list_for_user(me)
        assert [c.title for c in listed] == ["Back", "New", "Old"]
    async with raw_factory(ws_b) as uow:
        assert await uow.agent_conversations.get(old.id) is None
        assert await uow.agent_messages.list_for_conversation(old.id) == []
        with pytest.raises(NotFoundError):
            await uow.agent_conversations.update(old)
        with pytest.raises(ValueError):
            await uow.agent_conversations.add(
                AgentConversation(id=old.id, user_id=you, title="Mine?")
            )


@pytest.mark.skipif(not os.environ.get("TEST_POSTGRES_URL"), reason="needs Postgres")
async def test_engine_recovers_when_server_drops_idle_connection():
    """Neon closes idle connections; the next request must not 500 on a dead pooled one."""
    url = os.environ["TEST_POSTGRES_URL"]
    engine, killer = make_engine(url), make_engine(url)
    try:
        async with engine.connect() as conn:
            pid = (await conn.exec_driver_sql("SELECT pg_backend_pid()")).scalar()
        async with killer.connect() as conn:
            await conn.exec_driver_sql(f"SELECT pg_terminate_backend({pid})")
        async with engine.connect() as conn:
            assert (await conn.exec_driver_sql("SELECT 1")).scalar() == 1
    finally:
        await engine.dispose()
        await killer.dispose()


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_migrations_match_the_models(backend, tmp_path):
    """Alembic finds nothing to change after upgrading to head, on SQLite and Postgres."""
    from alembic.autogenerate import compare_metadata
    from alembic.migration import MigrationContext

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'drift.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        await run_migrations(engine)
        async with engine.connect() as conn:
            diff = await conn.run_sync(
                lambda c: compare_metadata(MigrationContext.configure(c), Base.metadata)
            )
        assert diff == []
    finally:
        await engine.dispose()


async def test_triage_and_habit_flags_filter_and_persist(uow_factory):
    async with uow_factory() as uow:
        await uow.tasks.add(Task(title="Podcast idea", needs_triage=True))
        await uow.tasks.add(Task(title="Stretch", habit=True))
        await uow.tasks.add(Task(title="Pay rent", deadline=date(2026, 12, 1)))
        await uow.tasks.add(
            Task(title="Haircut", appointment=True, location="Supercuts", people=["Sam", "Jo"])
        )
        await uow.commit()
    async with uow_factory() as uow:

        async def titles(**f):
            return [t.title for t in await uow.tasks.list(TaskFilter(sort="created", **f))]

        assert await titles(needs_triage=True) == ["Podcast idea"]
        assert await titles(needs_triage=False) == ["Stretch", "Pay rent", "Haircut"]
        assert await titles(habit=True) == ["Stretch"]
        [cut] = await uow.tasks.list(TaskFilter(appointment=True))
        assert (cut.title, cut.location, cut.people) == ("Haircut", "Supercuts", ["Sam", "Jo"])
        assert await titles(appointment=False) == ["Podcast idea", "Stretch", "Pay rent"]
        # Only items with a deadline, up to and including the day.
        assert await titles(deadline_before=date(2026, 12, 1)) == ["Pay rent"]
        assert await titles(deadline_before=date(2026, 11, 30)) == []
        [rent] = await uow.tasks.list(TaskFilter(deadline_before=date(2027, 1, 1)))
        assert rent.deadline == date(2026, 12, 1)
        idea = (await uow.tasks.list(TaskFilter(needs_triage=True)))[0]
        idea.needs_triage = False
        await uow.tasks.update(idea)
        await uow.commit()
    async with uow_factory() as uow:
        assert await uow.tasks.list(TaskFilter(needs_triage=True)) == []


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_migration_turns_notes_habits_and_types_into_task_attributes(backend, tmp_path):
    """0022: notes need triage, habits keep their runs, other types become labels."""
    from alembic import command
    from alembic.config import Config

    from slate.db import MIGRATIONS_DIR

    ts = UTCDateTime()

    def upgrade(connection, target: str) -> None:  # noqa: ANN001
        cfg = Config()
        cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
        cfg.attributes["connection"] = connection
        command.upgrade(cfg, target)

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'm.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)
    user, ws = new_id(), new_id()
    ids = {n: new_id() for n in range(1, 7)}
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        async with engine.begin() as conn:
            await conn.run_sync(upgrade, "0023_background_agents_start_off")

            async def put(name: str, /, **values) -> None:
                cols = [
                    sa.column(
                        k,
                        sa.Uuid()
                        if isinstance(v, uuid.UUID)
                        else ts
                        if k.endswith("_at")
                        else None,
                    )
                    for k, v in values.items()
                ]
                await conn.execute(sa.insert(sa.table(name, *cols)).values(**values))

            await put(
                "users",
                id=user,
                issuer="i",
                subject="s",
                name="Me",
                created_at=NOW,
                last_login_at=NOW,
            )
            await put(
                "workspaces",
                id=ws,
                owner_id=user,
                name="P",
                timezone="UTC",
                next_task_number=7,
                agent_enabled=False,
                agent_mode="suggest",
                agent_instructions="",
                created_at=NOW,
            )
            for pos, (key, actionable, lapse) in enumerate(
                [
                    ("task", True, False),
                    ("note", False, False),
                    ("habit", True, True),
                    ("practice", False, False),
                    ("errand", True, False),
                ]
            ):
                await put(
                    "item_types",
                    id=new_id(),
                    workspace_id=ws,
                    key=key,
                    name=key.title(),
                    description="",
                    color="#123456",
                    actionable=actionable,
                    lapse_missed=lapse,
                    position=pos,
                    created_at=NOW,
                    updated_at=NOW,
                )
            errand = new_id()
            await put(
                "labels",
                id=errand,
                workspace_id=ws,
                name="Errand",
                color="#000000",
                created_at=NOW,
                updated_at=NOW,
            )
            for n, (title, kind) in enumerate(
                [
                    ("Grout ideas", "note"),
                    ("Walk", "habit"),
                    ("Stoics", "practice"),
                    ("Buy milk", "errand"),
                    ("Pick grout", "task"),
                    ("Old note", "note"),
                ],
                start=1,
            ):
                await put(
                    "tasks",
                    id=ids[n],
                    workspace_id=ws,
                    number=n,
                    title=title,
                    description=f"About {title}",
                    kind=kind,
                    status="todo",
                    priority=0,
                    completed_runs=3 if kind == "habit" else 0,
                    rank=f"a{n}",
                    created_at=NOW,
                    updated_at=NOW,
                    **({"source_note_id": ids[1]} if n == 5 else {}),
                    **({"deleted_at": NOW} if n == 6 else {}),
                )
            await put(
                "activity",
                id=new_id(),
                workspace_id=ws,
                task_id=ids[2],
                kind="completed_run",
                data="{}",
                created_at=NOW,
            )
        await run_migrations(engine)

        factory = SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW))
        async with factory(ws) as uow:
            live = {t.number: t for t in await uow.tasks.list(TaskFilter(include_closed=True))}
            gone = await uow.tasks.list(TaskFilter(trashed=True))
            labels = {lb.name: lb.id for lb in await uow.labels.list()}
            assert [(t.title, t.needs_triage) for t in gone] == [("Old note", True)]
            assert {n: (t.needs_triage, t.habit) for n, t in live.items()} == {
                1: (True, False),
                2: (False, True),
                3: (True, False),
                4: (False, False),
                5: (False, False),
            }
            assert live[1].title == "Grout ideas" and live[1].description == "About Grout ideas"
            assert live[2].completed_runs == 3
            assert len(await uow.activity.list_for_task(ids[2])) == 1
            assert set(labels) == {"Errand", "Practice"} and labels["Errand"] == errand
            assert live[3].label_ids == [labels["Practice"]]
            assert live[4].label_ids == [errand]
            [link] = await uow.comments.list_for_task(ids[1])
            assert "SLT-5: Pick grout" in link.body
    finally:
        await engine.dispose()


async def test_oauth_codes_redeem_once_and_refresh_tokens_rotate_once(raw_factory):
    """The single-use guarantees of OAuth rest on these two conditional writes."""
    ws = await new_workspace(raw_factory, "oauth")
    async with raw_factory() as uow:
        user_id = (await uow.workspaces.get(ws)).owner_id
        code = await uow.oauth_codes.add(
            OAuthCode(
                "c1",
                user_id,
                ws,
                "https://app/cimd",
                "App",
                "http://127.0.0.1/cb",
                "x" * 43,
                NOW + timedelta(seconds=60),
            )
        )
        key = await uow.api_keys.add(
            ApiKey(
                user_id,
                ws,
                "App",
                "a1",
                ApiKeyKind.MCP,
                client_id="https://app/cimd",
                expires_at=NOW + timedelta(hours=1),
                refresh_digest="r1",
                refresh_expires_at=NOW + timedelta(days=30),
            )
        )
        await uow.commit()
    async with raw_factory() as uow:
        assert (await uow.oauth_codes.redeem("c1", NOW)).used_at == NOW
        assert await uow.oauth_codes.redeem("c1", NOW) is None
        await uow.oauth_codes.link(code.id, key.id)
        assert await uow.oauth_codes.count_since(user_id, NOW - timedelta(hours=1)) == 1
        await uow.commit()
    async with raw_factory() as uow:
        assert (await uow.oauth_codes.get_by_digest("c1")).api_key_id == key.id
        args = {
            "digest": "a2",
            "new_refresh_digest": "r2",
            "expires_at": NOW,
            "refresh_expires_at": NOW + timedelta(days=30),
        }
        assert await uow.api_keys.rotate("r1", "https://other/cimd", NOW, **args) is None
        rotated = await uow.api_keys.rotate("r1", "https://app/cimd", NOW, **args)
        assert (rotated.digest, rotated.refresh_digest, rotated.previous_refresh_digest) == (
            "a2",
            "r2",
            "r1",
        )
        assert await uow.api_keys.rotate("r1", "https://app/cimd", NOW, **args) is None
        await uow.commit()
    async with raw_factory() as uow:
        assert (await uow.api_keys.get_by_digest("a2")).client_id == "https://app/cimd"
        await uow.api_keys.revoke_by_previous_refresh("r1", NOW)
        await uow.commit()
    async with raw_factory() as uow:
        assert (await uow.api_keys.get_by_digest("a2")).revoked_at == NOW


async def test_agents_attribution_and_assignees(raw_factory):
    """Agents are per workspace with one per client; tasks, comments, pending changes,
    and keys keep the agent they name; tasks filter by assignee."""
    from slate.domain import Agent, PendingChange

    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    async with raw_factory() as uow:
        owner = (await uow.workspaces.get(ws_a)).owner_id
    async with raw_factory(ws_a) as uow:
        claude = await uow.agents.add(Agent(name="Claude Code", client_id="https://c/cimd"))
        manual = await uow.agents.add(Agent(name="Script"))
        mine = await uow.tasks.add(Task(title="Fix bug", assignee_agent_id=claude.id))
        await uow.tasks.add(Task(title="Call mom", assignee_user_id=owner))
        await uow.tasks.add(Task(title="Loose end"))
        await uow.comments.add(
            Comment(task_id=mine.id, body="On it", via="mcp", agent_id=claude.id)
        )
        await uow.pending_changes.add(
            PendingChange("save_tasks", {}, "x", "mcp", owner, agent_id=claude.id)
        )
        await uow.api_keys.add(
            ApiKey(owner, ws_a, "Claude Code", "d1", ApiKeyKind.MCP, agent_id=claude.id)
        )
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        assert [a.name for a in await uow.agents.list()] == ["Claude Code", "Script"]
        assert (await uow.agents.get_by_client_id("https://c/cimd")).id == claude.id
        renamed = await uow.agents.get(manual.id)
        renamed.name = "Nightly script"
        assert (await uow.agents.update(renamed)).name == "Nightly script"

        def listed(**kw):
            return uow.tasks.list(TaskFilter(sort="created", **kw))

        assert titles(await listed(assignee_agent_id=claude.id)) == ["Fix bug"]
        assert titles(await listed(assignee_user_id=owner)) == ["Call mom"]
        assert titles(await listed(unassigned=True)) == ["Loose end"]
        assert (await uow.tasks.get(mine.id)).assignee_agent_id == claude.id
        [comment] = await uow.comments.list_for_task(mine.id)
        assert (comment.via, comment.agent_id) == ("mcp", claude.id)
        assert (await uow.pending_changes.list())[0].agent_id == claude.id
        key = await uow.api_keys.get_by_digest("d1")
        assert key.agent_id == claude.id
        key.agent_id = manual.id
        assert (await uow.api_keys.update(key)).agent_id == manual.id
    async with raw_factory(ws_a) as uow:
        with pytest.raises((ValueError, IntegrityError)):
            await uow.agents.add(Agent(name="Again", client_id="https://c/cimd"))
            await uow.commit()
    async with raw_factory(ws_b) as uow:
        assert await uow.agents.list() == []
        assert await uow.agents.get(claude.id) is None
        # Another workspace may have its own agent for the same client.
        await uow.agents.add(Agent(name="Claude Code", client_id="https://c/cimd"))
        await uow.commit()


async def test_database_allows_one_assignee(raw_factory):
    if isinstance(raw_factory, MemoryUnitOfWorkFactory):
        pytest.skip("the check constraint lives in SQL; TaskService enforces it everywhere")
    from slate.domain import Agent

    ws = await new_workspace(raw_factory, "a")
    async with raw_factory() as uow:
        owner = (await uow.workspaces.get(ws)).owner_id
    async with raw_factory(ws) as uow:
        agent = await uow.agents.add(Agent(name="Bot"))
        await uow.commit()
    async with raw_factory(ws) as uow:
        with pytest.raises((ValueError, IntegrityError)):
            await uow.tasks.add(
                Task(title="both", assignee_user_id=owner, assignee_agent_id=agent.id)
            )
            await uow.commit()


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_agents_migration_backfills_existing_mcp_keys(backend, tmp_path):
    """0011 gives every mcp key an agent: one per OAuth client per workspace, one per
    manual key. Tasks, comments, and activity survive the table rebuilds."""
    from uuid import UUID

    from alembic import command
    from alembic.config import Config
    from sqlalchemy import Uuid, column, insert, table

    from slate.db import MIGRATIONS_DIR
    from slate.domain import new_id
    from slate.models import TS

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'm.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)

    def upgrade(conn, target: str) -> None:
        cfg = Config()
        cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, target)

    user, ws, task = new_id(), new_id(), new_id()
    oauth1, oauth2, manual, rest = new_id(), new_id(), new_id(), new_id()
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        async with engine.begin() as conn:
            await conn.run_sync(upgrade, "0010_mcp_oauth")

            async def put(table_name: str, /, **values) -> None:
                cols = [
                    column(k, Uuid() if isinstance(v, UUID) else TS if k.endswith("_at") else None)
                    for k, v in values.items()
                ]
                await conn.execute(insert(table(table_name, *cols)).values(**values))

            stamps = {"created_at": NOW}
            await put(
                "users", id=user, issuer="i", subject="s", name="Me", last_login_at=NOW, **stamps
            )
            await put(
                "workspaces",
                id=ws,
                owner_id=user,
                name="P",
                timezone="UTC",
                next_task_number=2,
                agent_enabled=False,
                agent_mode="suggest",
                agent_instructions="",
                **stamps,
            )
            await put(
                "item_types",
                id=new_id(),
                workspace_id=ws,
                key="task",
                name="Task",
                description="",
                color="#000000",
                actionable=True,
                position=0,
                updated_at=NOW,
                **stamps,
            )
            for key_id, name, kind, client in [
                (oauth1, "Claude", "mcp", "https://claude.ai/cimd"),
                (oauth2, "Claude (new)", "mcp", "https://claude.ai/cimd"),
                (manual, "Script", "mcp", None),
                (rest, "Zapier", "rest", None),
            ]:
                await put(
                    "api_keys",
                    id=key_id,
                    user_id=user,
                    workspace_id=ws,
                    name=name,
                    digest=key_id.hex,
                    kind=kind,
                    client_id=client,
                    **stamps,
                )
            await put(
                "tasks",
                id=task,
                workspace_id=ws,
                number=1,
                title="Keep me",
                description="",
                kind="task",
                status="todo",
                priority=0,
                completed_runs=0,
                position=0,
                updated_at=NOW,
                **stamps,
            )
            await put(
                "comments",
                id=new_id(),
                workspace_id=ws,
                task_id=task,
                body="hi",
                updated_at=NOW,
                **stamps,
            )
            await put(
                "activity",
                id=new_id(),
                workspace_id=ws,
                task_id=task,
                kind="created",
                data="{}",
                **stamps,
            )
        await run_migrations(engine)

        factory = SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW))
        async with factory(ws) as uow:
            agents = {a.id: a for a in await uow.agents.list()}
            keys = {k.id: k for k in await uow.api_keys.list_for_user(user)}
            assert sorted((a.name, a.client_id) for a in agents.values()) == [
                ("Claude (new)", "https://claude.ai/cimd"),
                ("Script", None),
            ]
            assert keys[oauth1].agent_id == keys[oauth2].agent_id is not None
            script = keys[manual].agent_id
            assert script is not None and agents[script].name == "Script"
            assert keys[rest].agent_id is None
            kept = await uow.tasks.get(task)
            assert kept is not None and kept.assignee_agent_id is None
            assert len(await uow.comments.list_for_task(task)) == 1
            assert len(await uow.activity.list_for_task(task)) == 1
    finally:
        await engine.dispose()


async def test_push_devices_and_reminder_claims(raw_factory):
    """A device is keyed by endpoint and moves to whoever saves it; a reminder claims once."""
    ws_a = await new_workspace(raw_factory, "a")
    async with raw_factory() as uow:
        me = await uow.users.record_sign_in(Account("https://iss/", "me", "me"))
        you = await uow.users.record_sign_in(Account("https://iss/", "you", "you"))
        first = await uow.push_devices.save(
            PushDevice(me.id, "https://web.push.apple.com/1", "k", "a")
        )
        await uow.push_devices.save(PushDevice(me.id, "https://web.push.apple.com/2", "k", "a"))
        # The same endpoint saved again updates it in place, and can change hands.
        again = await uow.push_devices.save(
            PushDevice(you.id, "https://web.push.apple.com/1", "k2", "a2")
        )
        await uow.commit()
    assert again.id == first.id and again.created_at == NOW
    async with raw_factory() as uow:
        assert [d.endpoint for d in await uow.push_devices.list_for_user(me.id)] == [
            "https://web.push.apple.com/2"
        ]
        [moved] = await uow.push_devices.list_for_user(you.id)
        assert (moved.p256dh, moved.auth) == ("k2", "a2")
        await uow.push_devices.delete_endpoint(me.id, "https://web.push.apple.com/1")  # not mine
        await uow.push_devices.delete(moved.id)
        await uow.commit()
        assert await uow.push_devices.list_for_user(you.id) == []

    async with raw_factory(ws_a) as uow:
        task = await uow.tasks.add(Task(title="Call the plumber"))
        await uow.commit()
    at = NOW + timedelta(hours=1)
    async with raw_factory() as uow:
        assert await uow.reminder_sends.claim(task.id, at)
        assert not await uow.reminder_sends.claim(task.id, at)
        assert await uow.reminder_sends.claim(task.id, at + timedelta(days=1))
        await uow.commit()
    async with raw_factory() as uow:
        assert not await uow.reminder_sends.claim(task.id, at)


async def test_access_requests_one_per_email_and_dismissed_stay_away(raw_factory):
    async with raw_factory() as uow:
        assert await uow.users.first() is None
        owner = await uow.users.record_sign_in(Account("https://iss/", "owner", "Owner"))
        await uow.users.record_sign_in(Account("https://iss/", "later", "Later"))
        assert await uow.access_requests.add(AccessRequest("Ada", "ada@example.com", "hi"))
        assert await uow.access_requests.add(AccessRequest("Bo", "bo@example.com"))
        await uow.commit()
    async with raw_factory() as uow:
        first = await uow.users.first()
        assert first is not None and first.id == owner.id
        # The same address again changes nothing: not the name, not the note.
        assert not await uow.access_requests.add(AccessRequest("Not Ada", "ada@example.com"))
        await uow.commit()
    async with raw_factory() as uow:
        ada, bo = sorted(await uow.access_requests.list_open(), key=lambda r: r.name)
        assert (ada.name, ada.note, ada.created_at) == ("Ada", "hi", NOW)
        assert await uow.access_requests.dismiss(ada.id)
        assert not await uow.access_requests.dismiss(ada.id)
        await uow.commit()
    async with raw_factory() as uow:
        assert not await uow.access_requests.add(AccessRequest("Ada", "ada@example.com"))
        assert [r.email for r in await uow.access_requests.list_open()] == [bo.email]
        assert await uow.access_requests.count() == 2


async def test_calendar_accounts_belong_to_one_workspace(raw_factory):
    ws_a = await new_workspace(raw_factory, "a")
    ws_b = await new_workspace(raw_factory, "b")
    cals = [{"url": "https://dav/cal/", "name": "Personal", "color": "#3a7bd5", "show": True}]
    async with raw_factory(ws_a) as uow:
        account = await uow.calendar_accounts.add(
            CalendarAccount("caldav", "Fastmail", "https://dav/", "me", "cipher", "word", cals)
        )
        await uow.commit()
    async with raw_factory(ws_b) as uow:
        assert await uow.calendar_accounts.list() == []
        assert await uow.calendar_accounts.get(account.id) is None
    async with raw_factory(ws_a) as uow:
        [got] = await uow.calendar_accounts.list()
        assert (got.calendars, got.write_calendar_url, got.created_at) == (cals, None, NOW)
        got.calendars = [{**cals[0], "show": False}]
        got.write_calendar_url = "https://dav/cal/"
        await uow.calendar_accounts.update(got)
        await uow.commit()
    async with raw_factory(ws_a) as uow:
        saved = await uow.calendar_accounts.get(account.id)
        assert saved is not None and saved.calendars[0]["show"] is False
        assert saved.write_calendar_url == "https://dav/cal/"
        await uow.calendar_accounts.delete(account.id)
        await uow.commit()
        assert await uow.calendar_accounts.list() == []


async def test_completions_by_time_and_tasks_by_id(uow_factory):
    async with uow_factory() as uow:
        a = await uow.tasks.add(Task(title="A"))
        b = await uow.tasks.add(Task(title="B", status=TaskStatus.DONE))
        await uow.tasks.add(Task(title="C"))
        for task, kind, hours in ((a, "completed_run", 1), (b, "completed", 5), (a, "updated", 2)):
            at = NOW + timedelta(hours=hours)
            await uow.activity.add(Activity(task_id=task.id, kind=kind, created_at=at))
        await uow.activity.add(
            Activity(task_id=b.id, kind="completed", created_at=NOW + timedelta(days=2))
        )
        await uow.commit()
    async with uow_factory() as uow:
        got = await uow.activity.list_between(
            ("completed", "completed_run"), NOW, NOW + timedelta(days=1)
        )
        assert [(x.task_id, x.kind) for x in got] == [(a.id, "completed_run"), (b.id, "completed")]
        found = await uow.tasks.list(TaskFilter(ids=(a.id, b.id), include_closed=True))
        assert sorted(t.title for t in found) == ["A", "B"]


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_conversations_migration_keeps_each_users_messages(backend, tmp_path):
    """0021 makes each user's message list one conversation, titled from the first owner
    message, and downgrading puts the messages back in one list."""
    from uuid import UUID

    from alembic import command
    from alembic.config import Config
    from sqlalchemy import Uuid, column, insert, table

    from slate.db import MIGRATIONS_DIR
    from slate.models import TS

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'm.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)

    def migrate(conn, target: str, down: bool = False) -> None:
        cfg = Config()
        cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
        cfg.attributes["connection"] = conn
        (command.downgrade if down else command.upgrade)(cfg, target)

    me, you, quiet = new_id(), new_id(), new_id()
    spaces = {me: new_id(), you: new_id(), quiet: new_id()}
    hour = timedelta(hours=1)
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        async with engine.begin() as conn:
            await conn.run_sync(migrate, "0020_task_trash")

            async def put(table_name: str, /, **values) -> None:
                cols = [
                    column(k, Uuid() if isinstance(v, UUID) else TS if k.endswith("_at") else None)
                    for k, v in values.items()
                ]
                await conn.execute(insert(table(table_name, *cols)).values(**values))

            for user, ws in spaces.items():
                await put(
                    "users",
                    id=user,
                    issuer="i",
                    subject=str(user),
                    name="U",
                    created_at=NOW,
                    last_login_at=NOW,
                )
                await put(
                    "workspaces",
                    id=ws,
                    owner_id=user,
                    name="P",
                    timezone="UTC",
                    next_task_number=1,
                    agent_enabled=True,
                    agent_mode="suggest",
                    agent_instructions="",
                    created_at=NOW,
                )
            long = "Plan   the\nkitchen remodel: tiles, cabinets, lighting, and the plumber visit"
            for user, role, content, images, at in [
                (me, "agent", "Hello", 0, NOW - 50 * hour),  # before any owner message
                (me, "owner", long, 0, NOW - 49 * hour),
                (me, "agent", "Done", 0, NOW - 48 * hour),
                (you, "owner", "", 2, NOW - 2 * hour),
                (you, "agent", "Two receipts", 0, NOW - hour),
            ]:
                await put(
                    "agent_messages",
                    id=new_id(),
                    workspace_id=spaces[user],
                    user_id=user,
                    role=role,
                    content=content,
                    image_count=images,
                    pending_change_ids="[]",
                    created_at=at,
                )
        await run_migrations(engine)

        factory = SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW))
        expected = {
            me: ("Plan the kitchen remodel: tiles, cabinets, lighting, and…", 3, 50, 48),
            you: ("2 images", 2, 2, 1),
        }
        for user, (title, count, first, last) in expected.items():
            async with factory(spaces[user]) as uow:
                [convo] = await uow.agent_conversations.list_for_user(user)
                assert (convo.title, convo.message_count, convo.archived_at) == (
                    title,
                    count,
                    None,
                )
                assert (convo.created_at, convo.last_message_at) == (
                    NOW - first * hour,
                    NOW - last * hour,
                )
                messages = await uow.agent_messages.list_for_conversation(convo.id)
                assert len(messages) == count
        async with factory(spaces[quiet]) as uow:
            assert await uow.agent_conversations.list_for_user(quiet) == []

        async with engine.connect() as conn:
            if backend == "sqlite":
                await conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
            await conn.run_sync(migrate, "0020_task_trash", True)
            await conn.commit()
        async with engine.connect() as conn:
            names = await conn.run_sync(lambda c: sa.inspect(c).get_table_names())
            cols = await conn.run_sync(
                lambda c: [x["name"] for x in sa.inspect(c).get_columns("agent_messages")]
            )
            kept = await conn.scalar(sa.text("SELECT count(*) FROM agent_messages"))
        assert "agent_conversations" not in names and "conversation_id" not in cols
        assert kept == 5
    finally:
        await engine.dispose()


async def test_ranks_order_items_and_projects(uow_factory):
    """New items and projects go last; a move puts one key between its new neighbours,
    in the order across every item or the one within the item's project."""
    from slate.domain import ProjectStatus
    from slate.services.tasks import TaskService, ValidationError

    clock = FixedClock(NOW)
    overall = TaskFilter(sort="rank", include_closed=True)

    def titles_of(tasks):
        return "".join(t.title for t in tasks)

    async with uow_factory() as uow:
        svc = TaskService(uow, clock)
        one = await uow.projects.add(Project(name="One"))
        two = await uow.projects.add(Project(name="Two"))
        a = await svc.create(Task(title="a", project_id=one.id))
        b = await svc.create(Task(title="b"))
        c = await svc.create(Task(title="c", project_id=one.id))
        d = await svc.create(Task(title="d", project_id=one.id))
        await uow.commit()
    in_one = TaskFilter(project_id=one.id, sort="project_rank", include_closed=True)

    async with uow_factory() as uow:
        svc = TaskService(uow, clock)
        assert titles_of(await uow.tasks.list(overall)) == "abcd"
        assert b.project_rank is None
        # Each order moves on its own.
        await svc.rank(d.id, after=a.id)
        await svc.rank(d.id, order="project", place="top")
        assert titles_of(await uow.tasks.list(overall)) == "adbc"
        assert titles_of(await uow.tasks.list(in_one)) == "dac"
        # "After a" means right after it, every time: not at the end of the list.
        await svc.rank(c.id, after=a.id)
        assert titles_of(await uow.tasks.list(overall)) == "acdb"
        await svc.rank(b.id, before=a.id)
        await svc.rank("SLT-1", place="bottom")
        assert titles_of(await uow.tasks.list(overall)) == "bcda"
        # A drop on a board column: the status and the place in one call.
        moved = await svc.rank(a.id, order="project", before=d.id, status=TaskStatus.IN_PROGRESS)
        assert moved.status == TaskStatus.IN_PROGRESS
        assert titles_of(await uow.tasks.list(in_one)) == "adc"
        # Moving to another project puts the item last there and keeps its overall place.
        await svc.update(d.id, {"project_id": two.id})
        assert titles_of(await uow.tasks.list(in_one)) == "ac"
        assert (await svc.get(d.id)).project_rank is not None
        assert titles_of(await uow.tasks.list(overall)) == "bcda"
        with pytest.raises(ValidationError):
            await svc.rank(b.id, order="project", place="top")  # b is in no project
        with pytest.raises(ValidationError):
            await svc.rank(a.id, order="project", after=d.id)  # d is in another project
        with pytest.raises(ValidationError):
            await svc.rank(a.id, before=c.id, place="top")

        assert [p.name for p in await uow.projects.list()] == ["One", "Two"]
        await svc.rank_project(two.id, before=one.id, status=ProjectStatus.PAUSED)
        three = await uow.projects.add(Project(name="Three"))
        assert [p.name for p in await uow.projects.list()] == ["Two", "One", "Three"]
        assert (await uow.projects.get(two.id)).status == ProjectStatus.PAUSED
        await svc.rank_project(three.id, after=two.id)
        assert [p.name for p in await uow.projects.list()] == ["Two", "Three", "One"]
        await uow.commit()


async def test_closed_after_adds_recently_closed_tasks(uow_factory):
    async with uow_factory() as uow:
        await uow.tasks.add(Task(title="open"))
        await uow.tasks.add(
            Task(title="last week", status=TaskStatus.DONE, completed_at=NOW - timedelta(days=6))
        )
        await uow.tasks.add(
            Task(title="long ago", status=TaskStatus.DONE, completed_at=NOW - timedelta(days=9))
        )
        await uow.commit()
    async with uow_factory() as uow:
        recent = TaskFilter(closed_after=NOW - timedelta(days=7), sort="rank")
        assert [t.title for t in await uow.tasks.list(recent)] == ["open", "last week"]
        assert [t.title for t in await uow.tasks.list(TaskFilter(sort="rank"))] == ["open"]


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_agents_start_off_migration_keeps_what_existing_workspaces_run(backend, tmp_path):
    """0023: an existing workspace's agents stay on unless it had switched them off, with
    their modes kept."""
    from alembic import command
    from alembic.config import Config

    from slate.db import MIGRATIONS_DIR
    from slate.services import background

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'agents.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)

    def migrate(conn, target: str) -> None:
        cfg = Config()
        cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, target)

    untouched, tuned = new_id(), new_id()
    stored = {
        # Stored under the old names; 0031 renames them.
        "triage": {"enabled": False, "mode": "auto"},
        "cleanup": {"mode": "autonomous", "instructions": "Keep links."},
        "categorize": {"mode": "autonomous"},
    }
    insert_user = sa.text(
        "INSERT INTO users (id, issuer, subject, name, created_at, last_login_at) "
        "VALUES (:id, 'i', :subject, 'U', :now, :now)"
    ).bindparams(sa.bindparam("id", type_=sa.Uuid()), sa.bindparam("now", type_=UTCDateTime()))
    insert_workspace = sa.text(
        "INSERT INTO workspaces (id, owner_id, name, timezone, next_task_number, agent_enabled, "
        "agent_mode, agent_instructions, background_agents, created_at) "
        "VALUES (:id, :owner, 'P', 'UTC', 1, :off, 'suggest', '', :agents, :now)"
    ).bindparams(
        sa.bindparam("id", type_=sa.Uuid()),
        sa.bindparam("owner", type_=sa.Uuid()),
        sa.bindparam("agents", type_=sa.JSON()),
        sa.bindparam("now", type_=UTCDateTime()),
    )
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        async with engine.begin() as conn:
            await conn.run_sync(migrate, "0022_ranks")
            for ws, agents in ((untouched, None), (tuned, stored)):
                owner = new_id()
                await conn.execute(insert_user, {"id": owner, "subject": str(owner), "now": NOW})
                await conn.execute(
                    insert_workspace,
                    {"id": ws, "owner": owner, "off": False, "agents": agents, "now": NOW},
                )
        await run_migrations(engine)

        factory = SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW))

        async def running(ws) -> dict[str, tuple[bool, str]]:
            async with factory(ws) as uow:
                rows = background.rows(await uow.settings.get())
            return {r["key"]: (r["enabled"], r["mode"]) for r in rows}

        # The morning plan came after that migration, so it starts off for everyone. The
        # gardener takes over from categorize, which both ran: its renames wait in Review
        # even where categorize ran autonomous, since categorize never renamed anything.
        # Clean up folds into triage, which both ran: triage is turned on, in its own mode,
        # and takes clean up's instructions.
        assert await running(untouched) == dict.fromkeys(
            ("duplicates", "triage", "gardener"), (True, "ask_first")
        ) | {"plan": (False, "ask_first")}
        assert await running(tuned) == {
            "duplicates": (True, "ask_first"),
            "triage": (True, "apply_small"),
            "gardener": (True, "apply_small"),
            "plan": (False, "ask_first"),
        }
        async with factory(tuned) as uow:
            triage = next(
                r for r in background.rows(await uow.settings.get()) if r["key"] == "triage"
            )
        assert triage["instructions"] == "Keep links."
    finally:
        await engine.dispose()


@pytest.mark.parametrize("backend", [b for b in BACKENDS if b != "memory"])
async def test_agent_modes_migration_keeps_what_every_agent_did(backend, tmp_path):
    """0031: the old mode names become the new ones, and each MCP client starts at its
    workspace's Agent mode, so nothing it does changes."""
    from alembic import command
    from alembic.config import Config

    from slate.db import MIGRATIONS_DIR
    from slate.services import background

    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'modes.db'}"
        if backend == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)

    def migrate(conn, target: str) -> None:
        cfg = Config()
        cfg.set_main_option("script_location", str(MIGRATIONS_DIR))
        cfg.attributes["connection"] = conn
        command.upgrade(cfg, target)

    uuid_, at = sa.Uuid(), UTCDateTime()
    insert_user = sa.text(
        "INSERT INTO users (id, issuer, subject, name, created_at, last_login_at) "
        "VALUES (:id, 'i', :subject, 'U', :now, :now)"
    ).bindparams(sa.bindparam("id", type_=uuid_), sa.bindparam("now", type_=at))
    insert_workspace = sa.text(
        "INSERT INTO workspaces (id, owner_id, name, timezone, next_task_number, agent_enabled, "
        "agent_mode, agent_instructions, background_agents, created_at) "
        "VALUES (:id, :owner, 'P', 'UTC', 1, false, :mode, '', :agents, :now)"
    ).bindparams(
        sa.bindparam("id", type_=uuid_),
        sa.bindparam("owner", type_=uuid_),
        sa.bindparam("agents", type_=sa.JSON()),
        sa.bindparam("now", type_=at),
    )
    insert_agent = sa.text(
        "INSERT INTO agents (id, workspace_id, name, created_at, updated_at) "
        "VALUES (:id, :ws, :name, :now, :now)"
    ).bindparams(
        sa.bindparam("id", type_=uuid_),
        sa.bindparam("ws", type_=uuid_),
        sa.bindparam("now", type_=at),
    )
    applying, asking = new_id(), new_id()
    try:
        if backend == "postgres":
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.drop_all)
                await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
        async with engine.begin() as conn:
            await conn.run_sync(migrate, "0030_audit_log")
            for ws, mode, agents in (
                # Stored under the old names, as before this migration.
                (applying, "apply", {"triage": {"enabled": True, "mode": "auto"}}),
                (asking, "suggest", {"gardener": {"enabled": True, "mode": "autonomous"}}),
            ):
                owner = new_id()
                await conn.execute(insert_user, {"id": owner, "subject": str(owner), "now": NOW})
                await conn.execute(
                    insert_workspace,
                    {"id": ws, "owner": owner, "mode": mode, "agents": agents, "now": NOW},
                )
                await conn.execute(
                    insert_agent, {"id": new_id(), "ws": ws, "name": "Claude Code", "now": NOW}
                )
        await run_migrations(engine)

        factory = SqlUnitOfWorkFactory(make_sessionmaker(engine), FixedClock(NOW))
        found = {}
        for ws in (applying, asking):
            async with factory(ws) as uow:
                settings = await uow.settings.get()
                [client] = await uow.agents.list()
                modes = {r["key"]: r["mode"] for r in background.rows(settings)}
                found[ws] = (settings.agent_mode, client.mode, modes)
        assert found[applying][:2] == ("apply_everything", "apply_everything")
        assert found[applying][2]["triage"] == "apply_small"
        assert found[asking][:2] == ("ask_first", "ask_first")
        assert found[asking][2]["gardener"] == "apply_everything"
    finally:
        await engine.dispose()
