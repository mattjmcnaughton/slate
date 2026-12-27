"""calendar accounts: other calendars read and written over CalDAV

One row per connected calendar account (Fastmail or another CalDAV server, or
Google over its CalDAV endpoint). The app password or refresh token is Fernet
ciphertext under ``MODEL_KEY_ENCRYPTION_KEY``. Events are not stored: Slate reads
them live when the calendar is open, so nothing here runs on its own.

Revision ID: 0015_calendar_accounts
Revises: 0014_task_duration
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0015_calendar_accounts"
down_revision: str | None = "0014_task_duration"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "calendar_accounts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
        sa.Column("provider", sa.String(16), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("base_url", sa.String(2048), nullable=False),
        sa.Column("username", sa.String(320), nullable=False),
        sa.Column("ciphertext", sa.Text(), nullable=False),
        sa.Column("hint", sa.String(8), nullable=False),
        sa.Column("calendars", sa.JSON(), nullable=False),
        sa.Column("write_calendar_url", sa.String(2048), nullable=True),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.UniqueConstraint("id", "workspace_id", name="uq_calendar_accounts_id_workspace"),
    )


def downgrade() -> None:
    op.drop_table("calendar_accounts")
