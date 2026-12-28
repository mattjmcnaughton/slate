"""clean up folds into triage: a workspace that ran clean up runs triage

Clean up rewrote items written as unstructured free text. Raw captures now all arrive
in Triage, so triage restructures a long capture's text when it shapes it, and clean up
is gone. A workspace that had clean up on gets triage on, so the rewrites do not stop.
Triage keeps its own mode and trigger: clean up's autonomous mode would also apply
titles and homes at once, which an owner who kept triage off never chose, so there the
rewrites wait in Review. Clean up's own instructions are added to triage's. The stored clean
up settings stay, unused, so a downgrade finds them.

Revision ID: 0029_cleanup_into_triage
Revises: 0028_appointments
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0029_cleanup_into_triage"
down_revision: str | None = "0028_appointments"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    workspaces = sa.table(
        "workspaces", sa.column("id", sa.Uuid()), sa.column("background_agents", sa.JSON())
    )
    conn = op.get_bind()
    for ws, stored in conn.execute(sa.select(workspaces.c.id, workspaces.c.background_agents)):
        agents = dict(stored or {})
        cleanup = agents.get("cleanup") or {}
        if not cleanup.get("enabled"):
            continue
        triage = dict(agents.get("triage") or {})
        triage["enabled"] = True
        told = str(cleanup.get("instructions") or "").strip()
        if told:
            mine = str(triage.get("instructions") or "").strip()
            triage["instructions"] = f"{mine}\n\n{told}" if mine else told
        if triage != agents.get("triage"):
            agents["triage"] = triage
            conn.execute(
                workspaces.update().where(workspaces.c.id == ws).values(background_agents=agents)
            )


def downgrade() -> None:
    """Nothing to undo: an older release finds clean up's settings where they were."""
