"""Named agents for MCP connections, attribution, and item assignees

An ``agents`` row is a named identity MCP connections act as (``domain.Agent``).
Every mcp ``api_keys`` row joins one: OAuth connections of the same client in a
workspace share one agent (named after the newest connection), and each manual
MCP key gets its own, named after the key. Comments and pending changes record
the agent that wrote them, and tasks get an assignee: the workspace's person or
an agent, never both (``ck_tasks_one_assignee``). New columns are nullable, so
nothing else changes; downgrade drops them and the agents.

Revision ID: 0011_agents
Revises: 0010_mcp_oauth
Create Date: 2026-12-26
"""

from collections.abc import Sequence
from typing import Any

import sqlalchemy as sa
from alembic import op

import slate.models
from slate.domain import new_id

revision: str = "0011_agents"
down_revision: str | None = "0010_mcp_oauth"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def _agent_fk(batch: Any, name: str, column: str = "agent_id") -> None:
    """Composite (column, workspace_id) -> agents, so no link crosses workspaces."""
    batch.create_foreign_key(name, "agents", [column, "workspace_id"], ["id", "workspace_id"])


def upgrade() -> None:
    agents = op.create_table(
        "agents",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("client_id", sa.Text(), nullable=True),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.UniqueConstraint("id", "workspace_id", name="uq_agents_id_workspace"),
    )
    op.create_index("ix_agents_workspace_id", "agents", ["workspace_id"])
    op.create_index(
        "uq_agents_client",
        "agents",
        ["workspace_id", "client_id"],
        unique=True,
        sqlite_where=sa.text("client_id IS NOT NULL"),
        postgresql_where=sa.text("client_id IS NOT NULL"),
    )

    with op.batch_alter_table("api_keys") as batch:
        batch.add_column(sa.Column("agent_id", sa.Uuid(), nullable=True))
        _agent_fk(batch, "fk_api_keys_agent")
    with op.batch_alter_table("oauth_codes") as batch:
        batch.add_column(sa.Column("agent_id", sa.Uuid(), nullable=True))
        batch.add_column(sa.Column("agent_name", sa.String(120), nullable=True))
    with op.batch_alter_table("comments") as batch:
        batch.add_column(sa.Column("via", sa.String(32), nullable=True))
        batch.add_column(sa.Column("agent_id", sa.Uuid(), nullable=True))
        _agent_fk(batch, "fk_comments_agent")
    with op.batch_alter_table("pending_changes") as batch:
        batch.add_column(sa.Column("agent_id", sa.Uuid(), nullable=True))
        _agent_fk(batch, "fk_pending_changes_agent")
    with op.batch_alter_table("tasks") as batch:
        batch.add_column(sa.Column("assignee_user_id", sa.Uuid(), nullable=True))
        batch.add_column(sa.Column("assignee_agent_id", sa.Uuid(), nullable=True))
        batch.create_foreign_key(
            "fk_tasks_assignee_user",
            "users",
            ["assignee_user_id"],
            ["id"],
            ondelete="SET NULL",
        )
        _agent_fk(batch, "fk_tasks_assignee_agent", "assignee_agent_id")
        batch.create_check_constraint(
            "ck_tasks_one_assignee", "assignee_user_id IS NULL OR assignee_agent_id IS NULL"
        )
        batch.create_index("ix_tasks_assignee_agent", ["workspace_id", "assignee_agent_id"])

    # Backfill: one agent per (workspace, OAuth client), one per manual MCP key.
    conn = op.get_bind()
    api_keys = sa.table(
        "api_keys",
        sa.column("id", sa.Uuid()),
        sa.column("workspace_id", sa.Uuid()),
        sa.column("name", sa.String()),
        sa.column("kind", sa.String()),
        sa.column("client_id", sa.Text()),
        sa.column("created_at", TS),
        sa.column("agent_id", sa.Uuid()),
    )
    c = api_keys.c
    keys = conn.execute(
        sa.select(c.id, c.workspace_id, c.name, c.client_id, c.created_at)
        .where(c.kind == "mcp")
        .order_by(c.created_at, c.id)
    ).all()
    made: dict[tuple, dict] = {}
    links: list[tuple] = []
    for key_id, ws_id, name, client_id, created_at in keys:
        group = (ws_id, client_id) if client_id else (ws_id, key_id)
        if group not in made:
            made[group] = {
                "id": new_id(),
                "workspace_id": ws_id,
                "name": name,
                "client_id": client_id,
                "created_at": created_at,
                "updated_at": created_at,
            }
        else:
            made[group]["name"] = name  # the newest connection's name
        links.append((key_id, made[group]["id"]))
    if made:
        op.bulk_insert(agents, list(made.values()))
    for key_id, agent_id in links:
        conn.execute(sa.update(api_keys).where(c.id == key_id).values(agent_id=agent_id))


def downgrade() -> None:
    with op.batch_alter_table("tasks") as batch:
        batch.drop_index("ix_tasks_assignee_agent")
        batch.drop_constraint("ck_tasks_one_assignee", type_="check")
        batch.drop_constraint("fk_tasks_assignee_agent", type_="foreignkey")
        batch.drop_constraint("fk_tasks_assignee_user", type_="foreignkey")
        batch.drop_column("assignee_agent_id")
        batch.drop_column("assignee_user_id")
    with op.batch_alter_table("pending_changes") as batch:
        batch.drop_constraint("fk_pending_changes_agent", type_="foreignkey")
        batch.drop_column("agent_id")
    with op.batch_alter_table("comments") as batch:
        batch.drop_constraint("fk_comments_agent", type_="foreignkey")
        batch.drop_column("agent_id")
        batch.drop_column("via")
    with op.batch_alter_table("oauth_codes") as batch:
        batch.drop_column("agent_name")
        batch.drop_column("agent_id")
    with op.batch_alter_table("api_keys") as batch:
        batch.drop_constraint("fk_api_keys_agent", type_="foreignkey")
        batch.drop_column("agent_id")
    op.drop_index("uq_agents_client", table_name="agents")
    op.drop_index("ix_agents_workspace_id", table_name="agents")
    op.drop_table("agents")
