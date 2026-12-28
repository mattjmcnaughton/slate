"""deadline: tasks.deadline, the last day an item can be done

``tasks.due_date`` stays the day planned to work on an item, and every view and the
calendar still follow it. ``tasks.deadline`` is a second, optional date that does not
move. No existing item has one.

Revision ID: 0032_deadline
Revises: 0031_agent_modes
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0032_deadline"
down_revision: str | None = "0031_agent_modes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("deadline", sa.Date(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.drop_column("deadline")
