"""One bounded ledger per owner and lane, no prompts or provider keys."""
from alembic import op
import sqlalchemy as sa

revision = "20261227_0017"
down_revision = "20261227_0016"
branch_labels = depends_on = None


def upgrade():
    op.create_table(
        "ai_allowances",
        sa.Column("user_id", sa.String(64), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("lane", sa.String(16), primary_key=True),
        sa.Column("day", sa.Integer, nullable=False),
        sa.Column("units", sa.BigInteger, nullable=False),
        sa.Column("leases", sa.JSON, nullable=False),
        if_not_exists=True,
    )


def downgrade():
    op.drop_table("ai_allowances")
