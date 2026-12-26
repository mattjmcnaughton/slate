"""MCP OAuth: connection columns on api_keys, and one-time authorization codes

Slate is the OAuth authorization server for its own /mcp (services/oauth.py), as
aleph and koach are. A connection is an mcp api_keys row with the client's id, its
access token's expiry, and its rotating refresh token. The new columns are null on
keys made in Settings. Purely additive; downgrade drops them.

Revision ID: 0010_mcp_oauth
Revises: 0009_user_model_keys
Create Date: 2026-12-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0010_mcp_oauth"
down_revision: str | None = "0009_user_model_keys"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    with op.batch_alter_table("api_keys") as batch:
        batch.add_column(sa.Column("client_id", sa.Text(), nullable=True))
        batch.add_column(sa.Column("expires_at", TS, nullable=True))
        batch.add_column(sa.Column("refresh_digest", sa.String(64), nullable=True))
        batch.add_column(sa.Column("previous_refresh_digest", sa.String(64), nullable=True))
        batch.add_column(sa.Column("refresh_expires_at", TS, nullable=True))
        batch.create_unique_constraint("uq_api_keys_refresh_digest", ["refresh_digest"])
        batch.create_unique_constraint(
            "uq_api_keys_previous_refresh_digest", ["previous_refresh_digest"]
        )

    op.create_table(
        "oauth_codes",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("code_digest", sa.String(64), nullable=False, unique=True),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("client_id", sa.Text(), nullable=False),
        sa.Column("client_name", sa.String(120), nullable=False),
        sa.Column("redirect_uri", sa.Text(), nullable=False),
        sa.Column("code_challenge", sa.String(128), nullable=False),
        sa.Column("expires_at", TS, nullable=False),
        sa.Column("used_at", TS, nullable=True),
        sa.Column(
            "api_key_id",
            sa.Uuid(),
            sa.ForeignKey("api_keys.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("created_at", TS, nullable=False),
    )
    op.create_index("ix_oauth_codes_user_created", "oauth_codes", ["user_id", "created_at"])


def downgrade() -> None:
    op.drop_index("ix_oauth_codes_user_created", table_name="oauth_codes")
    op.drop_table("oauth_codes")
    with op.batch_alter_table("api_keys") as batch:
        batch.drop_constraint("uq_api_keys_previous_refresh_digest", type_="unique")
        batch.drop_constraint("uq_api_keys_refresh_digest", type_="unique")
        for column in (
            "refresh_expires_at",
            "previous_refresh_digest",
            "refresh_digest",
            "expires_at",
            "client_id",
        ):
            batch.drop_column(column)
