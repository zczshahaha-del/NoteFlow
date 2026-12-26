"""Invalidate signed pages atomically for every writer, including bulk imports."""
from alembic import op

revision = "20261227_0018"
down_revision = "20261227_0017"
branch_labels = depends_on = None

_INDEXES = {
    "ix_notes_active_page": "notes (user_id, is_pinned DESC, updated_at DESC, id DESC) WHERE deleted_at IS NULL",
    "ix_notes_trash_page": "notes (user_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL",
    "ix_note_versions_page": "note_versions (user_id, note_id, created_at DESC, id DESC)",
}
_EVENTS = {
    "insert": ("NEW TABLE AS fresh", "SELECT user_id FROM fresh"),
    "delete": ("OLD TABLE AS prior", "SELECT user_id FROM prior"),
    "update": ("OLD TABLE AS prior NEW TABLE AS fresh",
               "SELECT user_id FROM prior UNION SELECT user_id FROM fresh"),
}


def upgrade():
    op.execute("""CREATE TABLE IF NOT EXISTS note_catalog_versions (
        user_id varchar(64) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        revision bigint NOT NULL
    )""")
    # One increment per affected account per statement, even for a bulk write.
    # A cascading account deletion must not recreate the version row.
    for event, (references, owners) in _EVENTS.items():
        op.execute(f"""
            CREATE FUNCTION nf_catalog_{event}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                INSERT INTO note_catalog_versions (user_id, revision)
                SELECT DISTINCT u.id, 1 FROM users u JOIN ({owners}) ids ON ids.user_id = u.id
                ORDER BY u.id
                ON CONFLICT (user_id) DO UPDATE SET revision = note_catalog_versions.revision + 1;
                RETURN NULL;
            END $$""")
        for table in ("notes", "note_categories"):
            op.execute(f"""CREATE TRIGGER nf_catalog_{event} AFTER {event} ON {table}
                REFERENCING {references} FOR EACH STATEMENT EXECUTE FUNCTION nf_catalog_{event}()""")
    for name, definition in _INDEXES.items():
        op.execute(f"CREATE INDEX {name} ON {definition}")


def downgrade():
    for name in _INDEXES:
        op.drop_index(name)
    for event in _EVENTS:
        for table in ("notes", "note_categories"):
            op.execute(f"DROP TRIGGER nf_catalog_{event} ON {table}")
        op.execute(f"DROP FUNCTION nf_catalog_{event}()")
    op.drop_table("note_catalog_versions")
