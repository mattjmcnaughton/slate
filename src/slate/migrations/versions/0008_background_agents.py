"""background agents: per-workspace agent settings and pending change details

Revision ID: 0008_background_agents
Revises: 0007_item_types
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0008_background_agents"
down_revision: str | None = "0007_item_types"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("workspaces") as b:
        b.add_column(sa.Column("background_agents", sa.JSON(), nullable=True))
    with op.batch_alter_table("pending_changes") as b:
        b.add_column(sa.Column("detail", sa.JSON(), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("pending_changes") as b:
        b.drop_column("detail")
    with op.batch_alter_table("workspaces") as b:
        b.drop_column("background_agents")
