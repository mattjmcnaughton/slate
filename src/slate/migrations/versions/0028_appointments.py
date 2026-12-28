"""appointments: a third flag on tasks, with a place and people

``tasks.appointment`` marks an item that happens at a fixed time, such as a haircut.
Planning never moves it, and it syncs to the calendar like any timed item.
``tasks.location`` is where it happens, and ``tasks.people`` lists who is involved,
as plain names. Every existing item is not an appointment.

Revision ID: 0028_appointments
Revises: 0027_gardener
Create Date: 2026-12-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0028_appointments"
down_revision: str | None = "0027_gardener"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.add_column(
            sa.Column("appointment", sa.Boolean(), nullable=False, server_default=sa.false())
        )
        b.add_column(sa.Column("location", sa.String(300), nullable=False, server_default=""))
        b.add_column(sa.Column("people", sa.JSON(), nullable=False, server_default=sa.text("'[]'")))


def downgrade() -> None:
    with op.batch_alter_table("tasks") as b:
        b.drop_column("people")
        b.drop_column("location")
        b.drop_column("appointment")
