"""item types: per-workspace types (task, note, ...) and tasks.kind

Every workspace gets the default types, and every existing task becomes a task.

Revision ID: 0007_item_types
Revises: 0006_drop_import_source
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models
from slate.domain import new_id

revision: str = "0007_item_types"
down_revision: str | None = "0006_drop_import_source"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)

# The types every workspace started with, written out so this migration stays fixed.
DEFAULTS = [
    {
        "key": "task",
        "name": "Task",
        "description": "Something to do: it can be finished, and may have a due date or repeat.",
        "color": "#2f6fde",
        "actionable": True,
        "position": 0,
    },
    {
        "key": "note",
        "name": "Note",
        "description": (
            "An idea, practice, reference, or thought worth keeping that is not "
            "something to do yet."
        ),
        "color": "#b7791f",
        "actionable": False,
        "position": 1,
    },
]


def upgrade() -> None:
    item_types = op.create_table(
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
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.UniqueConstraint("id", "workspace_id", name="uq_item_types_id_workspace"),
        sa.UniqueConstraint("workspace_id", "key", name="uq_item_types_key"),
    )
    op.create_index("ix_item_types_workspace_id", "item_types", ["workspace_id"])

    conn = op.get_bind()
    workspaces = conn.execute(sa.text("SELECT id, created_at FROM workspaces")).all()
    op.bulk_insert(
        item_types,
        [
            {
                "id": new_id(),
                "workspace_id": ws_id,
                **t,
                "created_at": created_at,
                "updated_at": created_at,
            }
            for ws_id, created_at in workspaces
            for t in DEFAULTS
        ],
    )

    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("kind", sa.String(40), nullable=False, server_default="task"))
        b.create_foreign_key(
            "fk_tasks_kind",
            "item_types",
            ["kind", "workspace_id"],
            ["key", "workspace_id"],
        )


def downgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.drop_constraint("fk_tasks_kind", type_="foreignkey")
        b.drop_column("kind")
    op.drop_index("ix_item_types_workspace_id", "item_types")
    op.drop_table("item_types")
