"""Task and agenda rules, on the memory fake with a fixed clock."""

from __future__ import annotations

from datetime import UTC, date, datetime

import pytest

from slate.clock import FixedClock
from slate.domain import Area, Project, Task, TaskFilter, TaskStatus, Workspace, new_id
from slate.repositories.base import NotFoundError
from slate.repositories.memory import MemoryUnitOfWorkFactory
from slate.scheduling import Recurrence, RecurrenceMode
from slate.services.agenda import build_agenda, project_progress
from slate.services.tasks import TaskService, ValidationError

# Saturday 2026-11-21, 09:00 in New York.
NOW = datetime(2026, 11, 21, 14, 0, tzinfo=UTC)
DAILY = Recurrence("FREQ=DAILY", RecurrenceMode.FIXED, date(2026, 11, 1), text="every day")


@pytest.fixture
def clock():
    return FixedClock(NOW)


@pytest.fixture
async def svc(clock):
    factory = MemoryUnitOfWorkFactory(clock)
    ws = await factory().workspaces.add(Workspace(owner_id=new_id()))
    return TaskService(factory(ws.id), clock)


async def test_late_fixed_run_skips_to_after_today(svc, clock):
    t = await svc.create(Task(title="Water plants", due_date=date(2026, 11, 18), recurrence=DAILY))
    done = await svc.complete(t.id)
    # Due the 18th, completed on the 21st: next is the 22nd, not the 19th.
    assert done.due_date == date(2026, 11, 22)
    assert done.status == TaskStatus.TODO
    assert done.completed_runs == 1
    kinds = [a.kind for a in await svc.uow.activity.list_for_task(t.id)]
    assert kinds == ["created", "completed_run"]


async def test_after_completion_counts_from_today(svc):
    rec = Recurrence("FREQ=DAILY;INTERVAL=3", RecurrenceMode.AFTER_COMPLETION, date(2026, 11, 1))
    t = await svc.create(Task(title="Water ferns", due_date=date(2026, 11, 15), recurrence=rec))
    assert (await svc.complete(t.id)).due_date == date(2026, 11, 24)


async def test_series_with_count_ends_done(svc):
    rec = Recurrence("FREQ=DAILY;COUNT=2", RecurrenceMode.FIXED, date(2026, 11, 21))
    t = await svc.create(Task(title="Two runs", recurrence=rec))
    assert t.due_date == date(2026, 11, 21)
    once = await svc.complete(t.id)
    assert once.status == TaskStatus.TODO and once.due_date == date(2026, 11, 22)
    # The rule has no run after the 22nd, so the second completion ends it.
    twice = await svc.complete(t.id)
    assert twice.status == TaskStatus.DONE


async def test_moving_a_repeating_run_keeps_the_rule(svc):
    t = await svc.create(Task(title="Run", due_date=date(2026, 11, 21), recurrence=DAILY))
    moved = await svc.update(t.id, {"due_date": date(2026, 11, 25)})
    assert moved.recurrence == DAILY and moved.due_date == date(2026, 11, 25)


async def test_subtask_rules(svc):
    parent = await svc.create(Task(title="Parent"))
    child = await svc.create(Task(title="Child", parent_id=parent.id))
    with pytest.raises(ValidationError):
        await svc.create(Task(title="Grandchild", parent_id=child.id))
    with pytest.raises(ValidationError):
        await svc.create(Task(title="Repeating child", parent_id=parent.id, recurrence=DAILY))
    assert await svc.open_subtasks(parent.id) == 1


async def test_task_in_project_drops_direct_area(svc):
    area = await svc.uow.areas.add(Area(name="Home"))
    proj = await svc.uow.projects.add(Project(name="Kitchen", area_id=area.id))
    t = await svc.create(Task(title="x", project_id=proj.id, area_id=area.id))
    assert t.area_id is None and t.project_id == proj.id


async def test_agenda_ghosts_and_overdue(svc):
    await svc.create(Task(title="Late", due_date=date(2026, 11, 19)))
    await svc.create(Task(title="Daily", due_date=date(2026, 11, 21), recurrence=DAILY))
    ag = await build_agenda(svc.uow, date(2026, 11, 21), date(2026, 11, 21), date(2026, 11, 23))
    assert [t.title for t in ag.overdue] == ["Late"]
    assert [t.title for t in ag.days[0].tasks] == ["Daily"]
    assert ag.days[0].ghosts == []
    assert [g.date for d in ag.days for g in d.ghosts] == [date(2026, 11, 22), date(2026, 11, 23)]


async def test_progress_ignores_repeating_and_canceled(svc):
    proj = await svc.uow.projects.add(Project(name="Marathon"))
    await svc.create(Task(title="Buy shoes", project_id=proj.id, status=TaskStatus.DONE))
    await svc.create(Task(title="Register", project_id=proj.id))
    await svc.create(Task(title="Skip", project_id=proj.id, status=TaskStatus.CANCELED))
    await svc.create(Task(title="Run", project_id=proj.id, recurrence=DAILY))
    p = (await project_progress(svc.uow, [proj]))[proj.id]
    assert (p.done, p.total) == (1, 2)


async def test_notes_have_no_schedule_and_a_task_becoming_a_note_drops_it(svc):
    with pytest.raises(ValidationError):
        await svc.create(Task(title="Idea", kind="note", due_date=date(2026, 12, 1)))
    with pytest.raises(ValidationError):
        await svc.create(Task(title="Idea", kind="ideas"))
    with pytest.raises(ValidationError):
        await svc.create(Task(title="Idea", kind="note", duration_minutes=30))
    t = await svc.create(
        Task(
            title="Try zettelkasten",
            priority=2,
            due_date=date(2026, 12, 1),
            duration_minutes=45,
            recurrence=DAILY,
        )
    )
    note = await svc.update(t.id, {"kind": "note"})
    assert (note.kind, note.due_date, note.duration_minutes, note.recurrence, note.priority) == (
        "note",
        None,
        None,
        None,
        0,
    )
    with pytest.raises(ValidationError):
        await svc.update(t.id, {"priority": 1})


async def test_a_duration_is_one_minute_to_a_day_and_survives_completing_a_run(svc):
    for bad in (0, 1441):
        with pytest.raises(ValidationError):
            await svc.create(Task(title="Stretch", duration_minutes=bad))
    t = await svc.create(Task(title="Stretch", duration_minutes=15, recurrence=DAILY))
    done = await svc.complete(t.id)
    assert (done.due_date, done.duration_minutes) == (date(2026, 11, 22), 15)
    assert (await svc.update(t.id, {"duration_minutes": None})).duration_minutes is None


async def test_an_item_has_at_most_one_assignee_and_assigning_is_logged(svc):
    from slate.domain import Agent

    owner = (await svc.uow.workspaces.get(svc.uow.workspace_id)).owner_id
    bot = await svc.uow.agents.add(Agent(name="Claude Code"))
    t = await svc.create(Task(title="Fix the bug", assignee_agent_id=bot.id))
    with pytest.raises(ValidationError):
        await svc.update(t.id, {"assignee_user_id": owner})  # the agent is still set
    with pytest.raises(ValidationError):
        await svc.update(t.id, {"assignee_agent_id": new_id()})  # no such agent
    with pytest.raises(ValidationError):
        await svc.update(t.id, {"assignee_agent_id": None, "assignee_user_id": new_id()})
    svc.via, svc.agent_id = "mcp", bot.id
    moved = await svc.update(t.id, {"assignee_agent_id": None, "assignee_user_id": owner})
    assert (moved.assignee_user_id, moved.assignee_agent_id) == (owner, None)
    svc.via = svc.agent_id = None
    await svc.update(t.id, {"assignee_user_id": None})
    log = [(a.kind, a.data) for a in await svc.uow.activity.list_for_task(t.id)]
    assert log == [
        ("created", {}),
        ("assigned", {"to": f"agent:{bot.id}"}),
        (
            "assigned",
            {
                "to": f"user:{owner}",
                "from": f"agent:{bot.id}",
                "via": "mcp",
                "agent_id": str(bot.id),
            },
        ),
        ("unassigned", {"from": f"user:{owner}"}),
    ]


async def test_comments_record_the_agent_that_wrote_them(svc):
    from slate.domain import Agent

    bot = await svc.uow.agents.add(Agent(name="Claude Code"))
    t = await svc.create(Task(title="Fix the bug"))
    mine = await svc.add_comment(t.id, "Looks done")
    svc.via, svc.agent_id = "mcp", bot.id
    theirs = await svc.add_comment(t.id, "Fixed in abc123")
    assert (mine.via, mine.agent_id) == (None, None)
    assert (theirs.via, theirs.agent_id) == ("mcp", bot.id)


# --- habits: missed runs lapse ----------------------------------------------------


async def _missed(svc, task_id):
    return [a.data for a in await svc.uow.activity.list_for_task(task_id) if a.kind == "missed_run"]


async def test_daily_habit_missed_for_three_days_rolls_to_today(svc):
    t = await svc.create(
        Task(title="Stretch", kind="habit", due_date=date(2026, 11, 18), recurrence=DAILY)
    )
    ag = await build_agenda(svc.uow, date(2026, 11, 21), date(2026, 11, 21), date(2026, 11, 23))
    assert ag.overdue == []
    assert [x.title for x in ag.days[0].tasks] == ["Stretch"]
    assert (await svc.get(t.id)).due_date == date(2026, 11, 21)
    assert await _missed(svc, t.id) == [
        {"due": "2026-11-18"},
        {"due": "2026-11-19"},
        {"due": "2026-11-20", "next": "2026-11-21"},
    ]
    # Reading again changes nothing.
    await svc.list(TaskFilter())
    assert len(await _missed(svc, t.id)) == 3
    # Today's run can still be done, and the habit moves on to tomorrow.
    done = await svc.complete(t.id)
    assert done.due_date == date(2026, 11, 22) and done.status == TaskStatus.TODO
    assert await svc.streak(done) == (1, 1)


async def test_fixed_habit_lapses_to_the_next_run_on_or_after_today(svc):
    rec = Recurrence("FREQ=WEEKLY;BYDAY=MO,TH", RecurrenceMode.FIXED, date(2026, 11, 2))
    t = await svc.create(
        Task(title="Gym", kind="habit", due_date=date(2026, 11, 16), recurrence=rec)
    )
    # Missed Mon 16 and Thu 19; Saturday the 21st is not a run, so it moves to Mon 23.
    assert (await svc.get(t.id)).due_date == date(2026, 11, 23)
    assert [m["due"] for m in await _missed(svc, t.id)] == ["2026-11-16", "2026-11-19"]


async def test_after_completion_habit_keeps_its_spacing_when_it_lapses(svc):
    rec = Recurrence("FREQ=DAILY;INTERVAL=3", RecurrenceMode.AFTER_COMPLETION, date(2026, 11, 1))
    t = await svc.create(
        Task(title="Run", kind="habit", due_date=date(2026, 11, 15), recurrence=rec)
    )
    assert [x.title for x in await svc.list(TaskFilter(due_after=date(2026, 11, 21)))] == ["Run"]
    assert (await svc.get(t.id)).due_date == date(2026, 11, 21)
    assert [m["due"] for m in await _missed(svc, t.id)] == ["2026-11-15", "2026-11-18"]
    # Completing counts from today, as after-completion rules do.
    assert (await svc.complete(t.id)).due_date == date(2026, 11, 24)


async def test_repeating_task_of_a_type_without_lapse_stays_overdue(svc):
    t = await svc.create(Task(title="Water plants", due_date=date(2026, 11, 18), recurrence=DAILY))
    ag = await build_agenda(svc.uow, date(2026, 11, 21), date(2026, 11, 21), date(2026, 11, 21))
    assert [x.title for x in ag.overdue] == ["Water plants"]
    assert (await svc.get(t.id)).due_date == date(2026, 11, 18)
    assert await _missed(svc, t.id) == []
    assert await svc.streak(t) is None


async def test_many_missed_runs_are_logged_as_one_entry(svc):
    rec = Recurrence("FREQ=DAILY", RecurrenceMode.FIXED, date(2026, 10, 1))
    t = await svc.create(
        Task(title="Read", kind="habit", due_date=date(2026, 10, 22), recurrence=rec)
    )
    await svc.list(TaskFilter())
    assert await _missed(svc, t.id) == [
        {"due": "2026-10-22", "through": "2026-11-20", "count": 30, "next": "2026-11-21"}
    ]


async def test_turning_lapse_on_for_a_type_lapses_its_items(svc):
    t = await svc.create(Task(title="Floss", due_date=date(2026, 11, 20), recurrence=DAILY))
    task_type = await svc.uow.item_types.get_by_key("task")
    task_type.lapse_missed = True
    await svc.uow.item_types.update(task_type)
    assert (await svc.get(t.id)).due_date == date(2026, 11, 21)


async def test_streak_breaks_on_a_missed_run_but_not_on_today(svc, clock):
    t = await svc.create(
        Task(title="Stretch", kind="habit", due_date=date(2026, 11, 21), recurrence=DAILY)
    )
    await svc.complete(t.id)  # Sat 21
    clock.advance(days=1)
    await svc.complete(t.id)  # Sun 22
    clock.advance(days=1)
    # Mon 23 is due today and not done yet: the streak still stands.
    assert await svc.streak(await svc.get(t.id)) == (2, 2)
    clock.advance(days=1)
    # Tue 24: Monday lapsed.
    assert await svc.streak(await svc.get(t.id)) == (0, 2)
    await svc.complete(t.id)  # Tue 24
    assert await svc.streak(await svc.get(t.id)) == (1, 2)
    for _ in range(2):
        clock.advance(days=1)
        await svc.complete(t.id)
    assert await svc.streak(await svc.get(t.id)) == (3, 3)


# --- notes: tasks made from a note ----------------------------------------------------


async def test_task_made_from_a_note_links_both_ways(svc):
    note = await svc.create(Task(title="Stoic ideas", kind="note"))
    task = await svc.create(Task(title="Read Seneca", source_note_id=note.id))
    assert task.source_note_id == note.id
    kinds = {a.kind: a.data for a in await svc.uow.activity.list_for_task(task.id)}
    assert kinds["made_from_note"] == {"note_id": str(note.id), "key": f"SLT-{note.number}"}
    kinds = {a.kind: a.data for a in await svc.uow.activity.list_for_task(note.id)}
    assert kinds["made_task"] == {"task_id": str(task.id), "key": f"SLT-{task.number}"}

    # In the Trash the note keeps its tasks' links, so restoring it brings them back.
    await svc.delete(note.id)
    assert (await svc.get(task.id)).source_note_id == note.id
    await svc.restore(note.id)
    assert (await svc.get(note.id)).title == "Stoic ideas"
    await svc.delete(note.id)
    await svc.delete_forever(note.id)
    kept = await svc.get(task.id)
    assert kept.title == "Read Seneca" and kept.source_note_id is None


async def test_the_trash_keeps_an_item_thirty_days(svc, clock):
    old = await svc.create(Task(title="Old"))
    await svc.delete(old.id)
    clock.advance(days=29, hours=23)
    newer = await svc.create(Task(title="Newer"))
    await svc.delete(newer.id)  # a delete also clears out what is past its time
    assert [t.title for t in await svc.trash()] == ["Newer", "Old"]
    clock.advance(hours=2)
    assert [t.title for t in await svc.trash()] == ["Newer"]
    with pytest.raises(NotFoundError):
        await svc.restore(old.id)
    assert (await svc.restore(f"SLT-{newer.number}")).deleted_at is None
    assert await svc.trash() == []


async def test_the_trash_lists_a_parent_once_and_restores_it_before_its_subtask(svc, clock):
    parent = await svc.create(Task(title="Paint the hall"))
    first = await svc.create(Task(title="Buy paint", parent_id=parent.id))
    await svc.create(Task(title="Tape edges", parent_id=parent.id))
    await svc.delete(first.id)
    clock.advance(minutes=5)
    await svc.delete(parent.id)
    assert [t.title for t in await svc.trash()] == ["Paint the hall", "Buy paint"]
    with pytest.raises(ValidationError):
        await svc.restore(first.id)
    await svc.restore(parent.id)
    assert [t.title for t in await svc.list(TaskFilter(parent_id=parent.id))] == ["Tape edges"]
    assert (await svc.restore(first.id)).parent_id == parent.id


async def test_only_a_note_in_this_workspace_can_be_a_source(clock):
    factory = MemoryUnitOfWorkFactory(clock)
    mine, other = [await factory().workspaces.add(Workspace(owner_id=new_id())) for _ in "ab"]
    svc = TaskService(factory(mine.id), clock)
    theirs = await TaskService(factory(other.id), clock).create(Task(title="Note", kind="note"))
    actionable = await svc.create(Task(title="A task"))
    for source in (actionable.id, theirs.id, new_id()):
        with pytest.raises(ValidationError):
            await svc.create(Task(title="x", source_note_id=source))
