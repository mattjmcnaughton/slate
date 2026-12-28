"""triage and habits: two booleans on tasks replace item types and notes

Everything in Slate is now something to do. ``tasks.needs_triage`` marks a raw
capture waiting in the Triage queue to become a real task; ``tasks.habit`` marks
a routine whose missed runs lapse. Item types (``item_types``, ``tasks.kind``)
and note links (``tasks.source_note_id``) go away:

- Items of a non-actionable type (notes) keep their title, body, and place and
  become tasks that need triage.
- Items of a type with ``lapse_missed`` (habits) become habits. Their repeat,
  runs, and history are untouched, so streaks carry over.
- Items of any other type the owner made get a label named after it, so the
  grouping survives.
- A note that tasks were made from gets a comment naming those tasks. Both
  items' histories already log the link (``made_task``, ``made_from_note``).
- Pending changes that set ``kind`` or ``source_note_id`` are rewritten to the
  new fields, so they still apply.

The downgrade brings back the default types (task, note, habit) and maps the
flags back to them; labels made here and the comments stay.

Revision ID: 0024_triage_and_habits
Revises: 0023_background_agents_start_off
Create Date: 2026-12-28
"""

from collections.abc import Sequence
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

import slate.models
from slate.domain import new_id

revision: str = "0024_triage_and_habits"
down_revision: str | None = "0023_background_agents_start_off"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)
BUILT_IN = ("task", "note", "habit")

tasks = sa.table(
    "tasks",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("number", sa.Integer()),
    sa.column("title", sa.String()),
    sa.column("kind", sa.String()),
    sa.column("needs_triage", sa.Boolean()),
    sa.column("habit", sa.Boolean()),
    sa.column("source_note_id", sa.Uuid()),
)
item_types = sa.table(
    "item_types",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("key", sa.String()),
    sa.column("name", sa.String()),
    sa.column("description", sa.Text()),
    sa.column("color", sa.String()),
    sa.column("actionable", sa.Boolean()),
    sa.column("lapse_missed", sa.Boolean()),
    sa.column("position", sa.Integer()),
    sa.column("created_at", TS),
    sa.column("updated_at", TS),
)
labels = sa.table(
    "labels",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("name", sa.String()),
    sa.column("color", sa.String()),
    sa.column("created_at", TS),
    sa.column("updated_at", TS),
)
task_labels = sa.table(
    "task_labels",
    sa.column("task_id", sa.Uuid()),
    sa.column("label_id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
)
comments = sa.table(
    "comments",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("task_id", sa.Uuid()),
    sa.column("body", sa.Text()),
    sa.column("created_at", TS),
    sa.column("updated_at", TS),
)
pending = sa.table(
    "pending_changes",
    sa.column("id", sa.Uuid()),
    sa.column("status", sa.String()),
    sa.column("input", sa.JSON()),
)


def _of_types(**flags: bool) -> sa.Exists:
    """Whether a task's kind is a type in its workspace with these flag values."""
    it = item_types.c
    return sa.exists().where(
        it.workspace_id == tasks.c.workspace_id,
        it.key == tasks.c.kind,
        *(getattr(it, k).is_(v) for k, v in flags.items()),
    )


def upgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.add_column(
            sa.Column("needs_triage", sa.Boolean(), nullable=False, server_default=sa.false())
        )
        b.add_column(sa.Column("habit", sa.Boolean(), nullable=False, server_default=sa.false()))

    conn = op.get_bind()
    now = datetime.now(UTC)
    conn.execute(tasks.update().where(_of_types(actionable=False)).values(needs_triage=True))
    conn.execute(tasks.update().where(_of_types(lapse_missed=True)).values(habit=True))

    # Types the owner made: a label of the same name keeps the grouping.
    it = item_types.c
    used = conn.execute(
        sa.select(it.workspace_id, it.key, it.name, it.color)
        .where(it.key.not_in(BUILT_IN))
        .where(sa.exists().where(tasks.c.workspace_id == it.workspace_id, tasks.c.kind == it.key))
    ).all()
    for ws_id, key, name, color in used:
        label_id = conn.execute(
            sa.select(labels.c.id).where(labels.c.workspace_id == ws_id, labels.c.name == name)
        ).scalar()
        if label_id is None:
            label_id = new_id()
            conn.execute(
                labels.insert().values(
                    id=label_id,
                    workspace_id=ws_id,
                    name=name,
                    color=color,
                    created_at=now,
                    updated_at=now,
                )
            )
        labelled = sa.select(task_labels.c.task_id).where(task_labels.c.label_id == label_id)
        ids = conn.execute(
            sa.select(tasks.c.id).where(
                tasks.c.workspace_id == ws_id, tasks.c.kind == key, tasks.c.id.not_in(labelled)
            )
        ).scalars()
        rows = [{"task_id": i, "label_id": label_id, "workspace_id": ws_id} for i in ids]
        if rows:
            conn.execute(task_labels.insert(), rows)

    # Tasks made from a note: the note's comment names them.
    made = conn.execute(
        sa.select(tasks.c.workspace_id, tasks.c.source_note_id, tasks.c.number, tasks.c.title)
        .where(tasks.c.source_note_id.is_not(None))
        .order_by(tasks.c.number)
    ).all()
    by_note: dict = {}
    for ws_id, note_id, number, title in made:
        by_note.setdefault((ws_id, note_id), []).append(f"- SLT-{number}: {title}")
    for (ws_id, note_id), lines in by_note.items():
        conn.execute(
            comments.insert().values(
                id=new_id(),
                workspace_id=ws_id,
                task_id=note_id,
                body="Tasks made from this when it was a note:\n\n" + "\n".join(lines),
                created_at=now,
                updated_at=now,
            )
        )

    # Pending drafts that still say kind or source_note_id.
    for pid, data in conn.execute(
        sa.select(pending.c.id, pending.c.input).where(pending.c.status == "pending")
    ).all():
        if not isinstance(data, dict) or not isinstance(data.get("tasks"), list):
            continue
        changed = False
        for item in data["tasks"]:
            if not isinstance(item, dict) or not ({"kind", "source_note_id"} & item.keys()):
                continue
            kind = item.pop("kind", None)
            item.pop("source_note_id", None)
            if kind == "note":
                item["needs_triage"] = True
            elif kind == "habit":
                item["habit"] = True
            changed = True
        if changed:
            conn.execute(pending.update().where(pending.c.id == pid).values(input=data))

    with op.batch_alter_table("tasks") as b:
        b.drop_constraint("fk_tasks_source_note", type_="foreignkey")
        b.drop_constraint("fk_tasks_kind", type_="foreignkey")
        b.drop_column("source_note_id")
        b.drop_column("kind")
    op.drop_index("ix_item_types_workspace_id", "item_types")
    op.drop_table("item_types")


DEFAULTS = [
    ("task", "Task", "Something to do.", "#2f6fde", True, False),
    ("note", "Note", "Something to remember.", "#b7791f", False, False),
    ("habit", "Habit", "A routine: missed days lapse.", "#1f7880", True, True),
]


def downgrade() -> None:
    op.create_table(
        "item_types",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("key", sa.String(40), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("description", sa.Text(), nullable=False),
        sa.Column("color", sa.String(16), nullable=False),
        sa.Column("actionable", sa.Boolean(), nullable=False),
        sa.Column("lapse_missed", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.UniqueConstraint("id", "workspace_id", name="uq_item_types_id_workspace"),
        sa.UniqueConstraint("workspace_id", "key", name="uq_item_types_key"),
    )
    op.create_index("ix_item_types_workspace_id", "item_types", ["workspace_id"])
    conn = op.get_bind()
    workspaces = sa.table("workspaces", sa.column("id", sa.Uuid()), sa.column("created_at", TS))
    ws = conn.execute(sa.select(workspaces.c.id, workspaces.c.created_at)).all()
    rows = [
        {
            "id": new_id(),
            "workspace_id": ws_id,
            "key": key,
            "name": name,
            "description": desc,
            "color": color,
            "actionable": actionable,
            "lapse_missed": lapse,
            "position": pos,
            "created_at": at,
            "updated_at": at,
        }
        for ws_id, at in ws
        for pos, (key, name, desc, color, actionable, lapse) in enumerate(DEFAULTS)
    ]
    if rows:
        conn.execute(item_types.insert(), rows)
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("kind", sa.String(40), nullable=False, server_default="task"))
        b.add_column(sa.Column("source_note_id", sa.Uuid(), nullable=True))
    conn.execute(tasks.update().where(tasks.c.habit.is_(True)).values(kind="habit"))
    conn.execute(tasks.update().where(tasks.c.needs_triage.is_(True)).values(kind="note"))
    with op.batch_alter_table("tasks") as b:
        b.create_foreign_key(
            "fk_tasks_kind", "item_types", ["kind", "workspace_id"], ["key", "workspace_id"]
        )
        b.create_foreign_key(
            "fk_tasks_source_note",
            "tasks",
            ["source_note_id", "workspace_id"],
            ["id", "workspace_id"],
        )
        b.drop_column("habit")
        b.drop_column("needs_triage")
