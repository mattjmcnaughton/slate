"""audit log: one append-only, hash-chained table of every change

``audit_events`` holds who changed what, when, and through which door, with each
changed field's before and after (secrets only say they changed). ``seq`` counts
from 1 per workspace and is unique with it; ``hash`` covers the entry and the
previous entry's hash. Triggers refuse UPDATE and DELETE on both backends. History
from before this migration is not copied in: the per-item activity keeps it.

Revision ID: 0030_audit_log
Revises: 0029_cleanup_into_triage
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0030_audit_log"
down_revision: str | None = "0029_cleanup_into_triage"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)

# Kept here as written on 2026-12-28 (models/__init__.py has the same for create_all).
APPEND_ONLY = {
    "sqlite": [
        "CREATE TRIGGER IF NOT EXISTS audit_events_no_update BEFORE UPDATE ON audit_events "
        "BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END",
        "CREATE TRIGGER IF NOT EXISTS audit_events_no_delete BEFORE DELETE ON audit_events "
        "BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END",
    ],
    "postgresql": [
        "CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger AS $$ "
        "BEGIN RAISE EXCEPTION 'audit_events is append-only'; END; $$ LANGUAGE plpgsql",
        "CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events "
        "FOR EACH ROW EXECUTE FUNCTION audit_events_append_only()",
    ],
}


def upgrade() -> None:
    op.create_table(
        "audit_events",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("workspace_id", sa.Uuid(), sa.ForeignKey("workspaces.id"), nullable=False),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        sa.Column("occurred_at", TS, nullable=False),
        sa.Column("action", sa.String(64), nullable=False),
        sa.Column("actor_type", sa.String(16), nullable=False),
        sa.Column("actor_id", sa.String(64)),
        sa.Column("actor_name", sa.String(200), nullable=False),
        sa.Column("source", sa.String(16), nullable=False),
        sa.Column("group_id", sa.Uuid(), nullable=False),
        sa.Column("target_type", sa.String(32), nullable=False),
        sa.Column("target_id", sa.String(64)),
        sa.Column("target_label", sa.String(300), nullable=False),
        sa.Column("item_id", sa.String(64)),
        sa.Column("changes", sa.JSON(), nullable=False),
        sa.Column("meta", sa.JSON(), nullable=False),
        sa.Column("reverses_id", sa.Uuid()),
        sa.Column("prev_hash", sa.String(64), nullable=False),
        sa.Column("hash", sa.String(64), nullable=False),
        sa.UniqueConstraint("workspace_id", "seq", name="uq_audit_events_seq"),
    )
    op.create_index("ix_audit_events_item", "audit_events", ["workspace_id", "item_id", "seq"])
    op.create_index("ix_audit_events_group", "audit_events", ["workspace_id", "group_id"])
    op.create_index("ix_audit_events_reverses", "audit_events", ["workspace_id", "reverses_id"])
    op.create_index("ix_audit_events_occurred", "audit_events", ["workspace_id", "occurred_at"])
    for sql in APPEND_ONLY.get(op.get_bind().dialect.name, []):
        op.execute(sql)


def downgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP FUNCTION IF EXISTS audit_events_append_only() CASCADE")
    op.drop_table("audit_events")
