"""the gardener takes over from categorize: a workspace that ran categorize runs it

Categorize moved items without a project into one. It is gone: new items without a home
wait in Triage, and the gardener files the rest, renames items that break a naming rule,
and fixes labels. A workspace that had categorize on gets the gardener on, so nothing it
ran stops. Its moves and labels apply at once as categorize's did in ``auto`` or
``autonomous``, but a rename waits in Review: the gardener starts in ``auto`` there, not
``autonomous``, since categorize never renamed anything. The stored categorize settings
stay, unused, so a downgrade finds them.

Revision ID: 0027_gardener_takes_over_categorize
Revises: 0026_projects_by_area
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0027_gardener_takes_over_categorize"
down_revision: str | None = "0026_projects_by_area"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    workspaces = sa.table(
        "workspaces", sa.column("id", sa.Uuid()), sa.column("background_agents", sa.JSON())
    )
    conn = op.get_bind()
    for ws, stored in conn.execute(sa.select(workspaces.c.id, workspaces.c.background_agents)):
        agents = dict(stored or {})
        categorize = agents.get("categorize") or {}
        if not categorize.get("enabled") or "gardener" in agents:
            continue
        mode = "propose" if categorize.get("mode", "propose") == "propose" else "auto"
        agents["gardener"] = {
            "enabled": True,
            "mode": mode,
            **{k: categorize[k] for k in ("trigger", "hour") if k in categorize},
        }
        conn.execute(
            workspaces.update().where(workspaces.c.id == ws).values(background_agents=agents)
        )


def downgrade() -> None:
    """Nothing to undo: an older release ignores the gardener's settings."""
