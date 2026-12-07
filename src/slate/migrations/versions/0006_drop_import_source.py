"""drop import source columns: the Linear/Todoist import is gone

Drops ``source``/``source_id`` and their per-workspace unique constraint from every
workspace-owned table.

Revision ID: 0006_drop_import_source
Revises: 0005_agent_access
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0006_drop_import_source"
down_revision: str | None = "0005_agent_access"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TABLES = ("areas", "projects", "labels", "tasks", "comments")


def upgrade() -> None:
    for name in TABLES:
        with op.batch_alter_table(name) as b:
            b.drop_constraint(f"uq_{name}_source", type_="unique")
            b.drop_column("source_id")
            b.drop_column("source")


def downgrade() -> None:
    for name in TABLES:
        with op.batch_alter_table(name) as b:
            b.add_column(sa.Column("source", sa.String(32)))
            b.add_column(sa.Column("source_id", sa.String(128)))
            b.create_unique_constraint(f"uq_{name}_source", ["workspace_id", "source", "source_id"])
