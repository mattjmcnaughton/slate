"""task trash: deleted items wait 30 days before they are gone

Deleting an item used to remove its row at once. It now stamps ``deleted_at``;
every read leaves stamped rows out, the owner can restore them, and they are
deleted for good once they are 30 days old.

Revision ID: 0020_task_trash
Revises: 0019_activity_by_time
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0020_task_trash"
down_revision: str | None = "0019_activity_by_time"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("deleted_at", TS, nullable=True))


def downgrade() -> None:
    # Items in the Trash would come back as live ones, so they go first.
    op.execute("DELETE FROM tasks WHERE deleted_at IS NOT NULL")
    with op.batch_alter_table("tasks") as b:
        b.drop_column("deleted_at")
