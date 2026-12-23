"""require action owner

Revision ID: 20261216131327
Revises: 20261216125753
Create Date: 2026-12-16 07:13:28.317316
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '20261216131327'
down_revision: Union[str, None] = '20261216125753'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Exactly one owner (NFR2): pre-owner F1 rows keep their history (NFR3) and are
    # assigned the first seeded person so the NOT NULL constraint can hold.
    op.execute(
        "UPDATE action_items SET owner_id = (SELECT min(id) FROM people) WHERE owner_id IS NULL"
    )
    op.alter_column("action_items", "owner_id", existing_type=sa.Integer(), nullable=False)


def downgrade() -> None:
    op.alter_column("action_items", "owner_id", existing_type=sa.Integer(), nullable=True)
