"""access_requests: people asking to use Slate from the signed-out landing page

Not workspace-scoped: the person has no account yet. One row per email address.

Revision ID: 0033_access_requests
Revises: 0032_deadline
Create Date: 2026-12-30
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0033_access_requests"
down_revision: str | None = "0032_deadline"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "access_requests",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("email", sa.String(254), nullable=False, unique=True),
        sa.Column("note", sa.Text(), nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("dismissed_at", TS, nullable=True),
    )


def downgrade() -> None:
    op.drop_table("access_requests")
