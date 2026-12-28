"""ranks: the owner's order of items and projects

Tasks get ``rank`` (one order across every item) and ``project_rank`` (an order
within each project); projects get ``rank``. They are ``slate.rank`` keys, which
sort byte by byte, so Postgres stores them with the C collation. The unused
integer ``position`` columns of tasks and projects go.

Existing items start in the order priority gave them (urgent first, then no
priority last), then by due date, then oldest first; projects keep their order.

Revision ID: 0022_ranks
Revises: 0021_agent_conversations
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

from slate.rank import keys_after

revision: str = "0022_ranks"
down_revision: str | None = "0021_agent_conversations"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _rank_type() -> sa.String:
    if op.get_bind().dialect.name == "postgresql":
        return sa.String(64, collation="C")
    return sa.String(64)


tasks = sa.table(
    "tasks",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("project_id", sa.Uuid()),
    sa.column("priority", sa.Integer()),
    sa.column("due_date", sa.Date()),
    sa.column("number", sa.Integer()),
    sa.column("rank", sa.String()),
    sa.column("project_rank", sa.String()),
)
projects = sa.table(
    "projects",
    sa.column("id", sa.Uuid()),
    sa.column("workspace_id", sa.Uuid()),
    sa.column("position", sa.Integer()),
    sa.column("rank", sa.String()),
)


def _number(conn: sa.Connection, table: sa.TableClause, column: str, groups: dict) -> None:
    rows = [
        {"row_id": id_, "key": key}
        for ids in groups.values()
        for id_, key in zip(ids, keys_after(None, len(ids)), strict=True)
    ]
    if rows:  # one batched statement: startup migrations must be quick on a remote database
        stmt = table.update().where(table.c.id == sa.bindparam("row_id"))
        conn.execute(stmt.values({column: sa.bindparam("key")}), rows)


def upgrade() -> None:
    rank = _rank_type()
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("rank", rank, nullable=True))
        b.add_column(sa.Column("project_rank", rank, nullable=True))
    with op.batch_alter_table("projects") as b:
        b.add_column(sa.Column("rank", rank, nullable=True))

    conn = op.get_bind()
    order = (
        sa.case((tasks.c.priority == 0, 9), else_=tasks.c.priority),
        sa.case((tasks.c.due_date.is_(None), 1), else_=0),
        tasks.c.due_date,
        tasks.c.number,
    )
    rows = conn.execute(
        sa.select(tasks.c.id, tasks.c.workspace_id, tasks.c.project_id).order_by(*order)
    ).all()
    overall: dict = {}
    by_project: dict = {}
    for id_, ws, project in rows:
        overall.setdefault(ws, []).append(id_)
        if project is not None:
            by_project.setdefault(project, []).append(id_)
    _number(conn, tasks, "rank", overall)
    _number(conn, tasks, "project_rank", by_project)

    rows = conn.execute(
        sa.select(projects.c.id, projects.c.workspace_id).order_by(
            projects.c.position, projects.c.id
        )
    ).all()
    by_ws: dict = {}
    for id_, ws in rows:
        by_ws.setdefault(ws, []).append(id_)
    _number(conn, projects, "rank", by_ws)

    with op.batch_alter_table("tasks") as b:
        b.alter_column("rank", existing_type=rank, nullable=False)
        b.drop_column("position")
    with op.batch_alter_table("projects") as b:
        b.alter_column("rank", existing_type=rank, nullable=False)
        b.drop_column("position")
    op.create_index("ix_tasks_rank", "tasks", ["workspace_id", "rank"])
    op.create_index("ix_tasks_project_rank", "tasks", ["project_id", "project_rank"])


def downgrade() -> None:
    op.drop_index("ix_tasks_project_rank", table_name="tasks")
    op.drop_index("ix_tasks_rank", table_name="tasks")
    with op.batch_alter_table("projects") as b:
        b.add_column(sa.Column("position", sa.Integer(), nullable=False, server_default="0"))
        b.drop_column("rank")
    with op.batch_alter_table("tasks") as b:
        b.add_column(sa.Column("position", sa.Integer(), nullable=False, server_default="0"))
        b.drop_column("project_rank")
        b.drop_column("rank")
