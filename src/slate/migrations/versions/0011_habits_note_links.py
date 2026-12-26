"""habits and note links: item_types.lapse_missed, a Habit type, tasks.source_note_id

``lapse_missed`` makes a repeating item's missed runs lapse instead of staying
overdue (services/tasks.py ``lapse_missed``). Every workspace gets the built-in
Habit type with it on, after its other types; a workspace that already has a
``habit`` type keeps it and gets the flag turned on. ``tasks.source_note_id`` is
the note a task was made from: a composite foreign key with no ON DELETE, since
a composite SET NULL would also null ``workspace_id``; the repositories clear it
when the note is deleted.

The Habit values are written out here, not read from ``default_item_types``, so
this migration does not change if the defaults do.

Revision ID: 0011_habits_note_links
Revises: 0010_mcp_oauth
Create Date: 2026-12-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models
from slate.domain import new_id

revision: str = "0011_habits_note_links"
down_revision: str | None = "0010_mcp_oauth"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)

HABIT = {
    "key": "habit",
    "name": "Habit",
    "description": (
        "Something done regularly to build a routine, such as stretching, reading, "
        "or a daily walk. It repeats; a missed day lapses instead of piling up as "
        "overdue, and done days build a streak."
    ),
    "color": "#1f7880",
    "actionable": True,
    "lapse_missed": True,
}


def upgrade() -> None:
    with op.batch_alter_table("item_types") as b:
        b.add_column(
            sa.Column("lapse_missed", sa.Boolean(), nullable=False, server_default=sa.false())
        )
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("source_note_id", sa.Uuid(), nullable=True))
        b.create_foreign_key(
            "fk_tasks_source_note",
            "tasks",
            ["source_note_id", "workspace_id"],
            ["id", "workspace_id"],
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
    conn = op.get_bind()
    conn.execute(item_types.update().where(item_types.c.key == "habit").values(lapse_missed=True))
    workspaces = sa.table("workspaces", sa.column("id", sa.Uuid()), sa.column("created_at", TS))
    t = item_types.c
    top = sa.select(sa.func.max(t.position)).where(t.workspace_id == workspaces.c.id)
    has_habit = sa.exists().where(t.workspace_id == workspaces.c.id, t.key == "habit")
    rows = conn.execute(
        sa.select(workspaces.c.id, workspaces.c.created_at, top.scalar_subquery()).where(~has_habit)
    ).all()
    if rows:
        op.bulk_insert(
            item_types,
            [
                {
                    "id": new_id(),
                    "workspace_id": ws_id,
                    **HABIT,
                    "position": (top if top is not None else -1) + 1,
                    "created_at": created_at,
                    "updated_at": created_at,
                }
                for ws_id, created_at, top in rows
            ],
        )


def downgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.drop_constraint("fk_tasks_source_note", type_="foreignkey")
        b.drop_column("source_note_id")
    # Habit types stay: items may use them, and they are ordinary types without the flag.
    with op.batch_alter_table("item_types") as b:
        b.drop_column("lapse_missed")
