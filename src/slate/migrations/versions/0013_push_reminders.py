"""push reminders: push_devices (Web Push subscriptions) and reminder_sends (claims)

``push_devices`` belongs to a person, not a workspace, like ``user_model_keys``.
``reminder_sends`` records each reminder claimed for sending, one row per task and
instant, so a restart or a second process never sends the same reminder twice.

Revision ID: 0013_push_reminders
Revises: 0012_habits_note_links
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0013_push_reminders"
down_revision: str | None = "0012_habits_note_links"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "push_devices",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "user_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        ),
        sa.Column("endpoint", sa.String(2048), nullable=False, unique=True),
        sa.Column("p256dh", sa.String(200), nullable=False),
        sa.Column("auth", sa.String(64), nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("last_seen_at", TS, nullable=False),
    )
    op.create_table(
        "reminder_sends",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "task_id",
            sa.Uuid(),
            sa.ForeignKey("tasks.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("remind_at", TS, nullable=False),
        sa.Column("sent_at", TS, nullable=False),
        sa.UniqueConstraint("task_id", "remind_at", name="uq_reminder_sends"),
    )


def downgrade() -> None:
    op.drop_table("reminder_sends")
    op.drop_table("push_devices")
