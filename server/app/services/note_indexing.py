"""Index intent belongs to the same transaction as the locked note."""
import json

from sqlalchemy import event, inspect, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import cfg
from app.models.db import ACTIVE_TARGET, TARGET_KEYS, Note, NoteIndexJob, RagIndexState
from app.services.embeddings import content_hash, embedding_enabled
from app.utils import random_id


def profile(rag: bool) -> str:
    from app.rag.pipeline.indexer import GRAPH_VERSION, PARSER_VERSION, CHUNKER_VERSION
    from app.services.markdown_index import MAX_CHUNK_CHARS

    spec = [GRAPH_VERSION, PARSER_VERSION, CHUNKER_VERSION, cfg.RAG_CHUNK_SIZE,
            cfg.RAG_CHUNK_OVERLAP] if rag else ["markdown-v1", MAX_CHUNK_CHARS, 0]
    spec.extend(["text-v1", cfg.EMBEDDING_PROVIDER, cfg.EMBEDDING_MODEL, cfg.EMBEDDING_DIMENSIONS,
                 embedding_enabled(), cfg.RAG_VECTOR_ENABLED if rag else True])
    return content_hash(json.dumps(spec, separators=(",", ":")))


def input_hash(value: str) -> str:
    return content_hash(json.dumps([cfg.EMBEDDING_PROVIDER, cfg.EMBEDDING_MODEL,
                                    cfg.EMBEDDING_DIMENSIONS, "text-v1", value]))


def current_target(job: NoteIndexJob, note: Note) -> bool:
    from app.rag.pipeline.indexer import GRAPH_VERSION
    return (job.graph_version in (None, GRAPH_VERSION) and job.target_revision == note.search_revision
            and job.target_profile == profile(job.graph_version is not None)
            and job.source_version == content_hash(note.content or ""))


async def _enqueue(session: AsyncSession, note: Note, rag: bool, force: bool):
    from app.rag.pipeline.indexer import GRAPH_VERSION, PARSER_VERSION, CHUNKER_VERSION, embedding_version
    from app.services.markdown_index import MAX_CHUNK_CHARS

    graph = GRAPH_VERSION if rag else None
    target = profile(rag)
    query = select(NoteIndexJob).filter_by(note_id=note.id, user_id=note.user_id, graph_version=graph,
                                           target_revision=note.search_revision, target_profile=target)
    for _ in range(3):
        active = await session.scalar(query.where(NoteIndexJob.status.in_(("pending", "running"))))
        if active:
            return active
        if not force:
            if rag:
                state = await session.get(RagIndexState, note.id, populate_existing=True)
                if (state and state.status == "indexed" and state.published_revision == note.search_revision
                        and state.published_profile == target):
                    return None
            elif note.section_revision == note.search_revision and note.section_profile == target:
                return None
        stmt = insert(NoteIndexJob).values(
            id=random_id(), note_id=note.id, user_id=note.user_id, status="pending", retry_count=0,
            max_retries=3, source_version=content_hash(note.content or ""), graph_version=graph,
            parser_version=PARSER_VERSION if rag else "markdown-v1",
            chunker_version=CHUNKER_VERSION if rag else f"chars-{MAX_CHUNK_CHARS}",
            embedding_version=embedding_version(), target_revision=note.search_revision, target_profile=target,
        ).on_conflict_do_nothing(index_elements=TARGET_KEYS, index_where=ACTIVE_TARGET)
        job = await session.scalar(stmt.returning(NoteIndexJob))
        if job:
            return job
    raise RuntimeError("index target changed repeatedly")


def _wake(_session):
    from app.services.index_worker import notify_index_worker
    notify_index_worker()


async def ensure_index_jobs(session: AsyncSession, note: Note, *, pipelines=("sections", "rag"), force=False):
    if note.deleted_at is not None:
        return {}
    await session.flush()
    jobs = {}
    for pipeline in pipelines:
        job = await _enqueue(session, note, pipeline == "rag", force)
        if job:
            jobs[pipeline] = job
    if jobs and not event.contains(session.sync_session, "after_commit", _wake):
        event.listen(session.sync_session, "after_commit", _wake)
    return jobs


async def register_note_change(session: AsyncSession, note: Note, *, force=False):
    # Before any flush, SQLAlchemy maintains the immutable pre-edit values.
    state = inspect(note)
    if state.persistent and any(state.attrs[k].history.has_changes()
                                for k in ("content", "title", "tags", "deleted_at")):
        note.search_revision += 1
        note.index_status = "outdated"
    return await ensure_index_jobs(session, note, force=force)
