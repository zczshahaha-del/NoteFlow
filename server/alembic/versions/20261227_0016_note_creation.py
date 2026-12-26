"""Keep creation identity independent of subsequent note edits."""
from alembic import op

revision = "20261227_0016"
down_revision = "20261213_0015"
branch_labels = depends_on = None


def upgrade():
    # Earlier records have no trustworthy initial payload.
    op.execute("ALTER TABLE notes ADD COLUMN IF NOT EXISTS creation_digest VARCHAR(64)")


def downgrade():
    op.drop_column("notes", "creation_digest")
