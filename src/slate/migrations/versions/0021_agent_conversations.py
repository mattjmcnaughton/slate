"""agent conversations: several sidebar conversations per user, kept until archived

Each user's single message list becomes their first conversation, titled from its
first owner message, so nothing is lost. Messages then belong to a conversation.

Revision ID: 0021_agent_conversations
Revises: 0020_task_trash
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models
from slate.conversations import title_for
from slate.domain import new_id

revision: str = "0021_agent_conversations"
down_revision: str | None = "0020_task_trash"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "agent_conversations",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column(
            "workspace_id",
            sa.Uuid(),
            sa.ForeignKey("workspaces.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("last_message_at", TS, nullable=False),
        sa.Column("archived_at", TS),
    )
    op.create_index(
        "ix_agent_conversations_user",
        "agent_conversations",
        ["workspace_id", "user_id", "archived_at", "last_message_at"],
    )
    with op.batch_alter_table("agent_messages") as b:
        b.add_column(sa.Column("conversation_id", sa.Uuid(), nullable=True))
        b.create_foreign_key(
            "fk_agent_messages_conversation",
            "agent_conversations",
            ["conversation_id"],
            ["id"],
            ondelete="CASCADE",
        )
        b.drop_index("ix_agent_messages_user")
        b.create_index("ix_agent_messages_conversation", ["conversation_id", "created_at"])

    _backfill()

    with op.batch_alter_table("agent_messages") as b:
        b.alter_column("conversation_id", existing_type=sa.Uuid(), nullable=False)


def _backfill() -> None:
    """One conversation per (workspace, user) that has messages."""
    messages = sa.table(
        "agent_messages",
        sa.column("id", sa.Uuid()),
        sa.column("workspace_id", sa.Uuid()),
        sa.column("user_id", sa.Uuid()),
        sa.column("conversation_id", sa.Uuid()),
        sa.column("role", sa.String()),
        sa.column("content", sa.Text()),
        sa.column("image_count", sa.Integer()),
        sa.column("created_at", TS),
    )
    conversations = sa.table(
        "agent_conversations",
        sa.column("id", sa.Uuid()),
        sa.column("workspace_id", sa.Uuid()),
        sa.column("user_id", sa.Uuid()),
        sa.column("title", sa.String()),
        sa.column("created_at", TS),
        sa.column("last_message_at", TS),
        sa.column("archived_at", TS),
    )
    conn = op.get_bind()
    rows = conn.execute(
        sa.select(
            messages.c.workspace_id,
            messages.c.user_id,
            messages.c.role,
            messages.c.content,
            messages.c.image_count,
            messages.c.created_at,
        ).order_by(
            messages.c.workspace_id,
            messages.c.user_id,
            messages.c.created_at,
            messages.c.id,
        )
    ).all()
    groups: dict[tuple, dict] = {}
    for ws, user, role, content, image_count, created_at in rows:
        g = groups.setdefault((ws, user), {"first": created_at, "title": None})
        g["last"] = created_at
        if g["title"] is None and role == "owner":
            g["title"] = title_for(content or "", image_count or 0)
    for (ws, user), g in groups.items():
        cid = new_id()
        conn.execute(
            conversations.insert().values(
                id=cid,
                workspace_id=ws,
                user_id=user,
                title=g["title"] or title_for(""),
                created_at=g["first"],
                last_message_at=g["last"],
                archived_at=None,
            )
        )
        conn.execute(
            messages.update()
            .where(messages.c.workspace_id == ws, messages.c.user_id == user)
            .values(conversation_id=cid)
        )


def downgrade() -> None:
    """Messages go back to one list per user; conversation titles and archiving are lost."""
    with op.batch_alter_table("agent_messages") as b:
        b.drop_index("ix_agent_messages_conversation")
        b.drop_constraint("fk_agent_messages_conversation", type_="foreignkey")
        b.drop_column("conversation_id")
        b.create_index("ix_agent_messages_user", ["workspace_id", "user_id", "created_at"])
    op.drop_index("ix_agent_conversations_user", table_name="agent_conversations")
    op.drop_table("agent_conversations")
