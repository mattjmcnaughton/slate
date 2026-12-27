"""background agents: drop the daily model-call counters

Each background agent's state in ``workspaces.background_agents`` kept ``day`` and
``calls`` for a daily cap on model calls. Every user now brings their own AI key with
its own spend limit, so the cap is gone and so are its counters.

Revision ID: 0017_drop_agent_call_counts
Revises: 0016_calendar_sync
Create Date: 2026-12-27
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017_drop_agent_call_counts"
down_revision: str | None = "0016_calendar_sync"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

workspaces = sa.table("workspaces", sa.column("id"), sa.column("background_agents", sa.JSON()))


def upgrade() -> None:
    conn = op.get_bind()
    for row in conn.execute(sa.select(workspaces.c.id, workspaces.c.background_agents)):
        agents = row.background_agents or {}
        kept = {
            key: {k: v for k, v in state.items() if k not in ("day", "calls")}
            for key, state in agents.items()
        }
        if kept != agents:
            conn.execute(
                workspaces.update().where(workspaces.c.id == row.id).values(background_agents=kept)
            )


def downgrade() -> None:
    # Nothing to restore: the counters started over every day anyway.
    pass
