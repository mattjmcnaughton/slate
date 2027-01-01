"""archive projects and areas: projects.archived_at and areas.archived_at

Archiving hides a project or an area, with its items and (for an area) its projects,
until it is unarchived; nothing inside changes. Both columns are nullable and start
empty, so every existing project and area stays as it was.

Revision ID: 0034_archive_projects_areas
Revises: 0033_access_requests
Create Date: 2027-01-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

import slate.models

revision: str = "0034_archive_projects_areas"
down_revision: str | None = "0033_access_requests"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

TS = slate.models.UTCDateTime(timezone=True)


def upgrade() -> None:
    for table in ("areas", "projects"):
        with op.batch_alter_table(table) as b:
            b.add_column(sa.Column("archived_at", TS, nullable=True))


def downgrade() -> None:
    # Archived projects and areas come back as active ones.
    for table in ("areas", "projects"):
        with op.batch_alter_table(table) as b:
            b.drop_column("archived_at")
