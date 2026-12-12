"""Fence index jobs and publications without rewriting historical targets."""
import sqlalchemy as sa
from alembic import op

revision = '20261213_0014'
down_revision = '20261123_0013'
branch_labels = depends_on = None

_COLUMNS = {
    "notes": ("search_revision", "section_revision", "section_profile"),
    "note_index_jobs": ("target_revision", "target_profile"),
    "rag_v2_index_states": ("published_revision", "published_profile"),
    "rag_v2_embeddings": ("input_hash",),
}


def upgrade():
    conn = op.get_bind()
    for table, names in _COLUMNS.items():
        existing = {c["name"]: c for c in sa.inspect(conn).get_columns(table)}
        for name in names:
            typ = sa.BigInteger() if name.endswith("revision") else sa.String(64)
            required = name == "search_revision"
            if name in existing:
                c = existing[name]
                if (str(c["type"]) != str(typ) or c["nullable"] == required
                        or (required and str(c["default"]).removesuffix("::bigint").strip("'") != "1")):
                    raise ValueError(f"incompatible column {table}.{name}")
            else:
                op.add_column(table, sa.Column(name, typ, nullable=not required,
                                               server_default="1" if required else None))
    # Compare the complete definition including the partial predicate. PostgreSQL
    # deparses casts differently by version, so use a temporary reference table.
    conn.execute(sa.text("CREATE TEMP TABLE nf_job_shape (LIKE note_index_jobs) ON COMMIT DROP"))
    definition = """(user_id,note_id,(coalesce(graph_version,'markdown-v1')),target_revision,target_profile)
        WHERE status IN ('pending','running') AND target_revision IS NOT NULL AND target_profile IS NOT NULL"""
    conn.execute(sa.text("CREATE UNIQUE INDEX nf_expected ON nf_job_shape " + definition))
    conn.execute(sa.text("CREATE UNIQUE INDEX IF NOT EXISTS uq_note_index_jobs_active_revision ON note_index_jobs " + definition))
    for idx in ("nf_expected", "uq_note_index_jobs_active_revision"):
        actual = conn.scalar(sa.text("SELECT pg_get_indexdef(to_regclass(:idx))"), {"idx": idx})
        if idx == "nf_expected":
            expected = actual.split(" USING ")[1]
        elif (not actual.startswith("CREATE UNIQUE INDEX ") or "note_index_jobs USING " not in actual
              or actual.split(" USING ")[1] != expected):
            raise ValueError("incompatible active revision index")
    conn.execute(sa.text("DROP TABLE nf_job_shape"))


def downgrade():
    op.drop_index("uq_note_index_jobs_active_revision", table_name="note_index_jobs")
    for table, names in _COLUMNS.items():
        for name in names:
            op.drop_column(table, name)
