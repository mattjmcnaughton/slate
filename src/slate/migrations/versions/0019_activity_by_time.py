"""activity by time: an index for what got done on a day

The calendar's Done row reads a workspace's completions in a date range.

Revision ID: 0019_activity_by_time
Revises: 0018_area_descriptions
Create Date: 2026-12-28
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0019_activity_by_time"
down_revision: str | None = "0018_area_descriptions"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index("ix_activity_workspace_created", "activity", ["workspace_id", "created_at"])


def downgrade() -> None:
    op.drop_index("ix_activity_workspace_created", table_name="activity")
