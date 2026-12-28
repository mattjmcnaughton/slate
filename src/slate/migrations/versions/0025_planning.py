"""planning hours: when the day runs, and weekly times that are unavailable

``workspaces.planning`` holds the hours Plan and the agents look for free time in,
and the times of the week the owner marked unavailable. Empty means 9 to 6 with
nothing unavailable, which is what Plan did before.

Revision ID: 0025_planning
Revises: 0024_triage_and_habits
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025_planning"
down_revision: str | None = "0024_triage_and_habits"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("workspaces", sa.Column("planning", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("workspaces", "planning")
