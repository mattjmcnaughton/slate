"""sidebar setting: list projects under their areas, or as one list

``workspaces.projects_by_area`` is true for every workspace, which is how the
sidebar listed projects before.

Revision ID: 0026_projects_by_area
Revises: 0025_planning
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0026_projects_by_area"
down_revision: str | None = "0025_planning"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "workspaces",
        sa.Column("projects_by_area", sa.Boolean(), nullable=False, server_default=sa.true()),
    )


def downgrade() -> None:
    with op.batch_alter_table("workspaces") as b:
        b.drop_column("projects_by_area")
