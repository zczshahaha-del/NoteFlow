"""Stage engine writes using private document ids."""
from alembic import op

revision = "20261213_0015"
down_revision = "20261213_0014"
branch_labels = depends_on = None


def upgrade():
    op.execute("ALTER TABLE memory_sources ADD COLUMN IF NOT EXISTS engine_document_id VARCHAR(64)")
    op.execute("""CREATE TABLE IF NOT EXISTS memory_write_attempts (
        id VARCHAR(64) PRIMARY KEY, user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        outbox_id VARCHAR(64) NOT NULL, locked_by VARCHAR(160) NOT NULL, locked_at TIMESTAMP NOT NULL,
        engine VARCHAR(32) NOT NULL, source_ids JSON NOT NULL, expected_versions JSON NOT NULL,
        external_ids JSON NOT NULL, status VARCHAR(32) NOT NULL, created_at TIMESTAMP NOT NULL,
        updated_at TIMESTAMP NOT NULL)""")
    op.execute("""CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_active_owner ON memory_write_attempts(user_id)
                  WHERE status IN ('prepared','executing')""")


def downgrade():
    op.drop_table("memory_write_attempts")
    op.drop_column("memory_sources", "engine_document_id")
