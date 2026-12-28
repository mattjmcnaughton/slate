"""background agents start off: existing workspaces keep the agents they have on

A background agent used to count as on until its owner switched it off. Now it runs
only once it is turned on, so a new workspace starts with all of them off. Workspaces
that exist already keep exactly what they run today: every agent of theirs that was on
only by that old default is recorded as on.

Revision ID: 0023_background_agents_start_off
Revises: 0022_ranks
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0023_background_agents_start_off"
down_revision: str | None = "0022_ranks"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# The agents that exist at this revision. One added later starts off for everyone.
AGENTS = ("duplicates", "triage", "categorize", "cleanup")


def upgrade() -> None:
    workspaces = sa.table(
        "workspaces", sa.column("id", sa.Uuid()), sa.column("background_agents", sa.JSON())
    )
    conn = op.get_bind()
    for ws, stored in conn.execute(sa.select(workspaces.c.id, workspaces.c.background_agents)):
        agents = dict(stored or {})
        for key in AGENTS:
            agents[key] = {"enabled": True, **(agents.get(key) or {})}
        if agents != stored:
            conn.execute(
                workspaces.update().where(workspaces.c.id == ws).values(background_agents=agents)
            )


def downgrade() -> None:
    """Nothing to undo: an agent recorded as on is also on under the old default."""
