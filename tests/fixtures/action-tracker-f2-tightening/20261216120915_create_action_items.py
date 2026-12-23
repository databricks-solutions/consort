"""create action items

Revision ID: 20261216120915
Revises: 20261216102932
Create Date: 2026-12-16 06:09:15.971472
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '20261216120915'
down_revision: Union[str, None] = '20261216102932'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "action_items",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "meeting_id",
            sa.Integer(),
            sa.ForeignKey("meetings.id", name="fk_action_items_meeting_id"),
            nullable=False,
        ),
        sa.Column("description", sa.Text(), nullable=False),
    )
    op.create_index("ix_action_items_meeting_id_id", "action_items", ["meeting_id", "id"])


def downgrade() -> None:
    op.drop_index("ix_action_items_meeting_id_id", table_name="action_items")
    op.drop_table("action_items")
