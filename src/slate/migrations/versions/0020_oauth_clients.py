"""oauth_clients: MCP clients that registered themselves (RFC 7591)

Clients that identify with a metadata document need no row; these do. Purely
additive, so the previous release still starts on this schema; downgrade drops it.

Revision ID: 0020_oauth_clients
Revises: 0019_activity_by_time
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0020_oauth_clients"
down_revision: str | None = "0019_activity_by_time"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "oauth_clients",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("client_id", sa.String(64), nullable=False, unique=True),
        sa.Column("client_name", sa.String(120), nullable=False),
        sa.Column("redirect_uris", sa.JSON(), nullable=False),
        sa.Column("registered_from", sa.String(64), nullable=False),
        sa.Column(
            "owner_user_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column("claimed_at", TS, nullable=True),
        sa.Column("created_at", TS, nullable=False),
    )
    op.create_index(
        "ix_oauth_clients_from_created", "oauth_clients", ["registered_from", "created_at"]
    )
    op.create_index("ix_oauth_clients_owner", "oauth_clients", ["owner_user_id"])


def downgrade() -> None:
    op.drop_index("ix_oauth_clients_owner", table_name="oauth_clients")
    op.drop_index("ix_oauth_clients_from_created", table_name="oauth_clients")
    op.drop_table("oauth_clients")
