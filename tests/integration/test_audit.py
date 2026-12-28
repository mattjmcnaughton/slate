"""The audit log: what each write records, the hash chain, and undo from the log.

Runs against memory and SQLite always, and Postgres when TEST_POSTGRES_URL is set.
"""

from __future__ import annotations

import asyncio
import os
from datetime import UTC, datetime

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import DBAPIError

from slate import audit
from slate.clock import FixedClock
from slate.db import make_engine, make_sessionmaker, run_migrations
from slate.domain import (
    Account,
    Area,
    AuditFilter,
    Label,
    ModelKey,
    Settings,
    Task,
    TaskStatus,
    Workspace,
)
from slate.models import Base
from slate.repositories.audited import AlreadyReversedError
from slate.repositories.memory import MemoryUnitOfWorkFactory
from slate.repositories.sql import SqlUnitOfWorkFactory
from slate.services import audit as audit_log

NOW = datetime(2026, 12, 28, 14, 0, tzinfo=UTC)
BACKENDS = ["memory", "sqlite"] + (["postgres"] if os.environ.get("TEST_POSTGRES_URL") else [])
MATT = audit.AuditContext(audit.OWNER, "Matt", "ui", actor_id="u1")


@pytest.fixture(params=BACKENDS)
async def backend(request, tmp_path):
    clock = FixedClock(NOW)
    if request.param == "memory":
        yield request.param, MemoryUnitOfWorkFactory(clock), None
        return
    url = (
        f"sqlite+aiosqlite:///{tmp_path / 'test.db'}"
        if request.param == "sqlite"
        else os.environ["TEST_POSTGRES_URL"]
    )
    engine = make_engine(url)
    if request.param == "postgres":
        async with engine.begin() as conn:
            await conn.exec_driver_sql("DROP TABLE IF EXISTS item_types CASCADE")
            await conn.run_sync(Base.metadata.drop_all)
            await conn.exec_driver_sql("DROP TABLE IF EXISTS alembic_version")
    await run_migrations(engine)
    yield request.param, SqlUnitOfWorkFactory(make_sessionmaker(engine), clock), engine
    await engine.dispose()


@pytest.fixture
async def ws(backend):
    _, raw, _ = backend
    async with raw() as uow:
        acct = await uow.users.record_sign_in(Account("https://iss/", "matt", "Matt"))
        w = await uow.workspaces.add(Workspace(owner_id=acct.id))
        await uow.commit()
    return w.id, acct.id


@pytest.fixture
def uow(backend, ws):
    _, raw, _ = backend
    return lambda: raw(ws[0])


async def entries(uow, **f):
    async with uow() as u:
        return list(reversed(await u.audit.list(AuditFilter(limit=500, **f))))


async def test_a_write_records_only_what_changed_with_who_and_where(uow):
    with audit.acting_as(MATT):
        async with uow() as u:
            task = await u.tasks.add(Task(title="Buy tiles", priority=2))
            await u.commit()
        async with uow() as u:
            t = await u.tasks.get(task.id)
            t.title, t.status = "Buy blue tiles", TaskStatus.DONE
            await u.tasks.update(t)
            await u.commit()
    made, done = await entries(uow, item_id=str(task.id))
    assert made.action == "task.created"
    assert made.changes["title"] == {"before": None, "after": "Buy tiles"}
    assert made.changes["priority"] == {"before": None, "after": 2}
    assert "description" not in made.changes  # still at its default
    assert done.action == "task.completed"
    assert set(done.changes) == {"title", "status"}
    assert done.changes["status"] == {"before": "todo", "after": "done"}
    assert (done.actor_type, done.actor_name, done.source) == ("owner", "Matt", "ui")
    assert done.target_label.endswith("Buy blue tiles")
    assert made.group_id == done.group_id  # one acting_as, one group


async def test_a_rolled_back_write_leaves_no_entry(backend, uow):
    name, _, _ = backend
    if name == "memory":
        pytest.skip("the memory fake does not roll back")
    async with uow() as u:
        await u.tasks.add(Task(title="Never saved"))  # no commit
    assert [e.action for e in await entries(uow)] == ["auth.signed_in", "workspace.created"]


async def test_secrets_only_say_they_changed(uow, ws):
    _, user_id = ws
    async with uow() as u:
        await u.model_keys.save(
            ModelKey(user_id=user_id, provider="anthropic", model="m", ciphertext="SECRET", hint="")
        )
        await u.commit()
    async with uow() as u:
        k = await u.model_keys.get_for_user(user_id)
        k.ciphertext = "SECRET-2"
        await u.model_keys.save(k)
        await u.commit()
    saved = [e for e in await entries(uow) if e.action == "ai_key.saved"]
    assert saved[0].changes["key"] == {"changed": True}
    assert saved[1].changes == {"key": {"changed": True}}
    assert "SECRET" not in repr([e.changes for e in saved] + [e.meta for e in saved])
    assert audit_log.irreversible(saved[1]) is not None


async def test_the_chain_verifies_and_catches_an_edited_or_deleted_entry(backend, uow):
    name, _, engine = backend
    async with uow() as u:
        for i in range(3):
            await u.labels.add(Label(name=f"l{i}"))
        await u.commit()
    async with uow() as u:
        ok = await audit_log.verify(u)
    assert ok.ok and ok.entries == 5 and ok.head_seq == 5
    if name == "memory":
        return
    async with engine.begin() as conn:
        # The table refuses edits outright ...
        with pytest.raises(DBAPIError, match="append-only"):
            await conn.execute(sa.text("UPDATE audit_events SET target_label = 'x'"))
    async with engine.begin() as conn:
        # ... so a tamperer has to switch the guard off first.
        if name == "sqlite":
            await conn.exec_driver_sql("DROP TRIGGER audit_events_no_update")
            await conn.exec_driver_sql("DROP TRIGGER audit_events_no_delete")
        else:
            await conn.exec_driver_sql("ALTER TABLE audit_events DISABLE TRIGGER USER")
        await conn.execute(sa.text("UPDATE audit_events SET target_label = 'forged' WHERE seq = 4"))
    async with uow() as u:
        bad = await audit_log.verify(u)
    assert (bad.ok, bad.broken_at) == (False, 4)
    assert "changed" in (bad.problem or "")
    async with engine.begin() as conn:
        await conn.execute(sa.text("DELETE FROM audit_events WHERE seq >= 4"))
        await conn.execute(sa.text("DELETE FROM audit_events WHERE seq = 2"))
    async with uow() as u:
        gone = await audit_log.verify(u)
    assert (gone.ok, gone.broken_at) == (False, 2)


async def test_concurrent_writers_keep_one_unbroken_chain(backend, uow):
    async def write(i: int) -> None:
        for _attempt in range(50):
            try:
                async with uow() as u:
                    await u.areas.add(Area(name=f"a{i}"))
                    await asyncio.sleep(0)  # let the others interleave
                    await u.commit()
                return
            except Exception as e:  # SQLite: another writer holds the lock; try again
                if "locked" not in str(e) and "busy" not in str(e).lower():
                    raise
                await asyncio.sleep(0.01)
        raise AssertionError("never committed")

    await asyncio.gather(*(write(i) for i in range(12)))
    async with uow() as u:
        result = await audit_log.verify(u)
    assert result.ok, result.problem
    assert result.entries == 14
    seqs = [e.seq for e in await entries(uow)]
    assert seqs == list(range(1, 15))


async def test_undo_puts_fields_back_as_a_new_entry_and_only_once(uow):
    async with uow() as u:
        task = await u.tasks.add(Task(title="Draft", priority=4))
        await u.commit()
    async with uow() as u:
        t = await u.tasks.get(task.id)
        t.title, t.priority = "Final", 1
        await u.tasks.update(t)
        await u.commit()
    edit = (await entries(uow, action="task.updated"))[-1]
    async with uow() as u:
        await audit_log.undo(u, [edit.id])
        await u.commit()
    async with uow() as u:
        back = await u.tasks.get(task.id)
    assert (back.title, back.priority) == ("Draft", 4)
    undo = (await entries(uow))[-1]
    assert undo.reverses_id == edit.id
    assert undo.changes["title"] == {"before": "Final", "after": "Draft"}
    async with uow() as u:
        with pytest.raises(audit_log.UndoError, match="already undone"):
            await audit_log.undo(u, [edit.id])
        # Undoing the undo is a redo.
        await audit_log.undo(u, [undo.id])
        await u.commit()
    async with uow() as u:
        assert (await u.tasks.get(task.id)).title == "Final"


async def test_undo_refuses_to_overwrite_a_later_edit(uow):
    async with uow() as u:
        task = await u.tasks.add(Task(title="A", priority=3))
        await u.commit()
    for title in ("B", "C"):
        async with uow() as u:
            t = await u.tasks.get(task.id)
            t.title = title
            await u.tasks.update(t)
            await u.commit()
    first = (await entries(uow, action="task.updated"))[0]  # A -> B
    async with uow() as u:
        with pytest.raises(audit_log.UndoError) as caught:
            await audit_log.undo(u, [first.id])
    assert caught.value.code == "conflict"
    assert caught.value.conflicts == [{"field": "title", "expected": "B", "now": "C"}]
    async with uow() as u:
        assert (await u.tasks.get(task.id)).title == "C"


async def test_undoing_a_label_delete_puts_it_back_on_its_items(uow):
    async with uow() as u:
        label = await u.labels.add(Label(name="errand", color="#ff0000"))
        task = await u.tasks.add(Task(title="Buy stamps", label_ids=[label.id]))
        await u.commit()
    async with uow() as u:
        await u.labels.delete(label.id)
        await u.commit()
    deleted = (await entries(uow, action="label.deleted"))[0]
    assert deleted.meta == {"tasks": [str(task.id)]}
    async with uow() as u:
        assert (await u.tasks.get(task.id)).label_ids == []
        await audit_log.undo(u, [deleted.id])
        await u.commit()
    async with uow() as u:
        again = await u.labels.get(label.id)
        assert (again.name, again.color) == ("errand", "#ff0000")
        assert (await u.tasks.get(task.id)).label_ids == [label.id]


async def test_trash_and_creation_undo_and_what_cannot_be_undone(uow):
    async with uow() as u:
        task = await u.tasks.add(Task(title="Temp"))
        await u.commit()
    made = (await entries(uow, action="task.created"))[0]
    async with uow() as u:
        await audit_log.undo(u, [made.id])  # to the Trash
        await u.commit()
    trashed = (await entries(uow))[-1]
    assert (trashed.action, trashed.reverses_id) == ("task.deleted", made.id)
    async with uow() as u:
        assert await u.tasks.get(task.id) is None
        await audit_log.undo(u, [trashed.id])  # and back out
        await u.commit()
    async with uow() as u:
        assert await u.tasks.get(task.id) is not None
        await u.tasks.trash(task.id)
        await u.tasks.delete(task.id)
        await u.commit()
    purged = (await entries(uow))[-1]
    assert purged.action == "task.purged"
    signed_in = (await entries(uow))[0]
    for e in (purged, signed_in):
        async with uow() as u:
            with pytest.raises(audit_log.UndoError) as caught:
                await audit_log.undo(u, [e.id])
        assert caught.value.code == "irreversible"


async def test_settings_undo_and_run_marks_stay_out(uow):
    async with uow() as u:
        s = await u.settings.get()
        s.timezone = "Europe/Paris"
        s.background_agents = {"triage": {"mode": "auto", "last_run_at": "x"}}
        await u.settings.save(s)
        await u.commit()
    (changed,) = await entries(uow, action="settings.updated")
    assert set(changed.changes) == {"timezone", "background_agents.triage.mode"}
    async with uow() as u:
        await audit_log.undo(u, [changed.id])
        await u.commit()
    async with uow() as u:
        s = await u.settings.get()
    assert s.timezone == Settings().timezone
    assert s.background_agents == {"triage": {"last_run_at": "x"}}


async def test_two_undos_of_one_entry_cannot_both_commit(backend, uow):
    if backend[0] != "postgres":
        pytest.skip("only Postgres runs two writers at once (SQLite takes turns)")
    async with uow() as u:
        task = await u.tasks.add(Task(title="One"))
        await u.commit()
    async with uow() as u:
        t = await u.tasks.get(task.id)
        t.title = "Two"
        await u.tasks.update(t)
        await u.commit()
    edit = (await entries(uow, action="task.updated"))[0]
    a_undid = asyncio.Event()

    async def first() -> None:
        async with uow() as a:
            await audit_log.undo(a, [edit.id])
            a_undid.set()
            await asyncio.sleep(0.5)  # the second reads "Two" meanwhile, then waits
            await a.commit()

    async def second() -> None:
        await a_undid.wait()
        async with uow() as b:
            await audit_log.undo(b, [edit.id])
            with pytest.raises(AlreadyReversedError):
                await b.commit()

    await asyncio.gather(first(), second())
    assert len([e for e in await entries(uow) if e.reverses_id == edit.id]) == 1
