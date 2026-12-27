"""area descriptions: free text the owner writes about an area

Projects already have a description. Areas get one too, so the owner can say what
belongs in each and the agents can read it when they file items.

Revision ID: 0018_area_descriptions
Revises: 0017_drop_agent_call_counts
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0018_area_descriptions"
down_revision: str | None = "0017_drop_agent_call_counts"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("areas") as b:
        b.add_column(sa.Column("description", sa.Text(), nullable=False, server_default=""))


def downgrade() -> None:
    with op.batch_alter_table("areas") as b:
        b.drop_column("description")
