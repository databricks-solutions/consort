"""add action owner and due date

Revision ID: 20261216125753
Revises: 20261216125751
Create Date: 2026-12-16 06:57:53.915090
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '20261216125753'
down_revision: Union[str, None] = '20261216125751'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("action_items", sa.Column("owner_id", sa.Integer(), nullable=True))
    op.add_column("action_items", sa.Column("due_date", sa.Date(), nullable=True))
    op.create_foreign_key(
        "fk_action_items_owner_id_people",
        "action_items",
        "people",
        ["owner_id"],
        ["id"],
        ondelete="RESTRICT",
    )
    op.create_index("ix_action_items_owner_id", "action_items", ["owner_id"])


def downgrade() -> None:
    op.drop_index("ix_action_items_owner_id", table_name="action_items")
    op.drop_constraint("fk_action_items_owner_id_people", "action_items", type_="foreignkey")
    op.drop_column("action_items", "due_date")
    op.drop_column("action_items", "owner_id")
