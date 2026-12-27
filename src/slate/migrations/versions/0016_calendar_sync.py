"""calendar sync: what Slate last saw on its calendar

Two-way sync needs to tell an item whose event was deleted on the calendar from an
item that was never put there. ``synced_uids`` lists Slate's events on the account's
Slate calendar after the last sync, and ``synced_at`` is when that sync ran.

Revision ID: 0016_calendar_sync
Revises: 0015_calendar_accounts
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0016_calendar_sync"
down_revision: str | None = "0015_calendar_accounts"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    with op.batch_alter_table("calendar_accounts") as b:
        b.add_column(
            sa.Column("synced_uids", sa.JSON(), nullable=False, server_default=sa.text("'[]'"))
        )
        b.add_column(sa.Column("synced_at", TS, nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("calendar_accounts") as b:
        b.drop_column("synced_at")
        b.drop_column("synced_uids")
