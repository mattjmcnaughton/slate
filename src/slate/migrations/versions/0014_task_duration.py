"""task duration: tasks.duration_minutes

How long an item takes, in minutes, or null. With a due time the calendar draws
the item as a block from that time. Existing items get null, so nothing moves.

Revision ID: 0014_task_duration
Revises: 0013_push_reminders
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0014_task_duration"
down_revision: str | None = "0013_push_reminders"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("duration_minutes", sa.Integer(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.drop_column("duration_minutes")
