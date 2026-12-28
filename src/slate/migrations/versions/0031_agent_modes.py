"""agent modes: one set of names, and a mode per MCP client

Agent mode (suggest/apply) and the background agents' modes (propose/auto/autonomous)
become one set: ask_first, apply_small, apply_everything. ``agents.mode`` gives each
MCP client its own mode; every existing client starts at its workspace's current
Agent mode, so nothing it does changes on deploy.

Revision ID: 0031_agent_modes
Revises: 0030_audit_log
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0031_agent_modes"
down_revision: str | None = "0030_audit_log"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

UP = {
    "suggest": "ask_first",
    "apply": "apply_everything",
    "propose": "ask_first",
    "auto": "apply_small",
    "autonomous": "apply_everything",
}
# Agent mode had no middle; Apply small changes goes back to asking first.
DOWN_AGENT = {"ask_first": "suggest", "apply_small": "suggest", "apply_everything": "apply"}
DOWN_BACKGROUND = {"ask_first": "propose", "apply_small": "auto", "apply_everything": "autonomous"}

workspaces = sa.table(
    "workspaces",
    sa.column("id", sa.Uuid),
    sa.column("agent_mode", sa.String),
    sa.column("background_agents", sa.JSON),
)
agents = sa.table("agents", sa.column("workspace_id", sa.Uuid), sa.column("mode", sa.String))


def _rewrite(agent: dict[str, str], background: dict[str, str]) -> None:
    conn = op.get_bind()
    for ws_id, mode, bg in conn.execute(
        sa.select(workspaces.c.id, workspaces.c.agent_mode, workspaces.c.background_agents)
    ).all():
        states = {k: dict(v) for k, v in (bg or {}).items()}
        for state in states.values():
            if state.get("mode") in background:
                state["mode"] = background[state["mode"]]
        conn.execute(
            sa.update(workspaces)
            .where(workspaces.c.id == ws_id)
            .values(agent_mode=agent.get(mode or "", mode), background_agents=states)
        )


def upgrade() -> None:
    _rewrite(UP, UP)
    with op.batch_alter_table("agents") as b:
        b.add_column(sa.Column("mode", sa.String(16), nullable=False, server_default="ask_first"))
    conn = op.get_bind()
    for ws_id, mode in conn.execute(sa.select(workspaces.c.id, workspaces.c.agent_mode)).all():
        conn.execute(sa.update(agents).where(agents.c.workspace_id == ws_id).values(mode=mode))


def downgrade() -> None:
    with op.batch_alter_table("agents") as b:
        b.drop_column("mode")
    _rewrite(DOWN_AGENT, DOWN_BACKGROUND)
