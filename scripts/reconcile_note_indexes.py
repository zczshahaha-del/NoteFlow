"""Read-only by default. Run after draining old workers. Cursor goes to a private file."""
import argparse
import asyncio
import json
import os
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import select

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))
from app.config import cfg
from app.database import AsyncSessionLocal, engine
from app.models.db import Note, NoteChunk, NoteSection, NoteEmbedding, NoteIndexJob, RagEmbedding, RagIndexState, RagNode
from app.services.embeddings import content_hash, embedding_enabled
from app.services.markdown_index import (
    legacy_embedding_inputs, parse_markdown_sections, split_section_chunks, _section_hash, _chunk_hash,
)
from app.rag.pipeline.indexer import parse_index_nodes, rag_embedding_inputs
from app.services.note_indexing import ensure_index_jobs, profile, current_target


def budget(note, pipelines):
    if not embedding_enabled():
        return 0
    texts = []
    if 'sections' in pipelines:
        texts.extend(legacy_embedding_inputs(note, parse_markdown_sections(note.content or '')).values())
    if 'rag' in pipelines:
        texts.extend(rag_embedding_inputs(note, parse_index_nodes(note)).values())
    return sum(len(t.encode()) + 8 for t in texts)


async def index_inventory(session, notes):
    """Only fetch compact row identities for this page, never embeddings or a second body copy."""
    ids = [note.id for note in notes if not note.deleted_at]
    actual = defaultdict(Counter)
    if not ids:
        return actual
    queries = {
        "sections": select(NoteSection.user_id, NoteSection.note_id, NoteSection.sort_order,
                           NoteSection.content_hash).where(NoteSection.note_id.in_(ids)),
        "chunks": select(NoteChunk.user_id, NoteChunk.note_id, NoteSection.sort_order,
                         NoteChunk.chunk_index, NoteChunk.content_hash).join(
                             NoteSection, NoteSection.id == NoteChunk.section_id
                         ).where(NoteChunk.note_id.in_(ids), NoteSection.note_id == NoteChunk.note_id,
                                 NoteSection.user_id == NoteChunk.user_id),
        "rag": select(RagNode.user_id, RagNode.note_id, RagNode.id, RagNode.content_hash,
                      RagNode.source_version).where(RagNode.note_id.in_(ids), RagNode.active.is_(True)),
    }
    for kind, query in queries.items():
        for owner, note_id, *identity in await session.execute(query):
            actual[owner, note_id, kind][tuple(identity)] += 1
    return actual


def check_inventory(note, state, actual, required):
    owner = note.user_id
    version = content_hash(note.content or "")
    if "sections" not in required:
        sections = parse_markdown_sections(note.content or "")
        expected = Counter((s.sort_order, _section_hash(s.title, s.content)) for s in sections)
        chunks = Counter((s.sort_order, i, _chunk_hash(note, s.title, chunk)) for s in sections
                         for i, chunk in enumerate(split_section_chunks(s.content)))
        if (note.index_version != version or expected != actual[owner, note.id, "sections"]
                or chunks != actual[owner, note.id, "chunks"]):
            required.add("sections")
    if "rag" not in required:
        nodes = parse_index_nodes(note)
        expected = Counter((n.id, n.content_hash, version) for n in nodes)
        if (state.user_id != owner or state.source_version != version or state.node_count != len(nodes)
                or expected != actual[owner, note.id, "rag"]):
            required.add("rag")


async def reconcile(args):
    counts = Counter(scanned=0, queued=0, tokens=0, missing=0, unpublished=0, inFlight=0)
    cursor = args.after_note_id
    while counts['scanned'] < args.max_notes:
        async with AsyncSessionLocal.begin() as s:
            query = select(Note).where(Note.id > cursor).order_by(Note.id).limit(
                min(args.batch_size, args.max_notes - counts['scanned']))
            if args.user_id:
                query = query.where(Note.user_id == args.user_id)
            notes = (await s.scalars(query.with_for_update() if args.apply else query)).all()
            if not notes:
                break
            inventory = await index_inventory(s, notes)
            for note in notes:
                jobs = (await s.scalars(select(NoteIndexJob).filter_by(
                    note_id=note.id, user_id=note.user_id).where(
                    NoteIndexJob.status.in_(('pending', 'running', 'failed'))))).all()
                active = set()
                for job in jobs:
                    if job.status == 'failed':
                        counts['failed'] += 1
                    elif not current_target(job, note) or note.deleted_at:
                        counts['stale'] += 1
                        if args.apply and (job.status == 'pending' or not job.heartbeat_at or
                                job.heartbeat_at < datetime.utcnow() - timedelta(seconds=cfg.INDEX_JOB_STALE_SECONDS)):
                            locked = await s.scalar(select(NoteIndexJob).where(
                                NoteIndexJob.id == job.id, NoteIndexJob.status == job.status,
                                NoteIndexJob.heartbeat_at == job.heartbeat_at).with_for_update(skip_locked=True))
                            if locked:
                                locked.status, locked.finished_at = 'cancelled', datetime.utcnow()
                                locked.error_code = 'STALE_TARGET'
                                locked.claimed_at = locked.claim_owner = locked.heartbeat_at = None
                    else:
                        active.add('rag' if job.graph_version else 'sections')
                required = set()
                if note.deleted_at:
                    counts['deleted'] += 1
                else:
                    state = await s.get(RagIndexState, note.id)
                    if not state or not state.published_revision or not note.section_revision:
                        counts['unknown'] += 1
                    if note.section_revision != note.search_revision or note.section_profile != profile(False):
                        required.add('sections')
                    if (not state or state.published_revision != note.search_revision or
                            state.published_profile != profile(True) or state.status != 'indexed'):
                        required.add('rag')
                    before = len(required)
                    check_inventory(note, state, inventory, required)
                    counts['incompleteArtifacts'] += len(required) - before
                    if embedding_enabled() and await s.scalar(
                        select(RagNode.id).outerjoin(RagEmbedding, (
                            (RagEmbedding.node_id == RagNode.id) &
                            (RagEmbedding.note_id == note.id) & (RagEmbedding.user_id == note.user_id) &
                            (RagEmbedding.provider == cfg.EMBEDDING_PROVIDER) &
                            (RagEmbedding.embedding_model == cfg.EMBEDDING_MODEL) &
                            (RagEmbedding.embedding_dim == cfg.EMBEDDING_DIMENSIONS)
                        )).where(
                            RagNode.note_id == note.id, RagNode.user_id == note.user_id, RagNode.active.is_(True),
                            RagEmbedding.input_hash.is_(None) | (RagEmbedding.status != 'indexed') |
                            RagEmbedding.embedding.is_(None),
                        ).limit(1)
                    ):
                        counts['incompleteVectors'] += 1
                        required.add('rag')
                    if embedding_enabled() and await s.scalar(
                        select(NoteChunk.id).where(
                            NoteChunk.note_id == note.id, NoteChunk.user_id == note.user_id,
                            ~select(NoteEmbedding.id).where(
                                NoteEmbedding.chunk_id == NoteChunk.id,
                                NoteEmbedding.note_id == note.id, NoteEmbedding.user_id == note.user_id,
                                NoteEmbedding.provider == cfg.EMBEDDING_PROVIDER,
                                NoteEmbedding.embedding_model == cfg.EMBEDDING_MODEL,
                                NoteEmbedding.embedding_dim == cfg.EMBEDDING_DIMENSIONS,
                                NoteEmbedding.status == 'indexed', NoteEmbedding.embedding.is_not(None),
                            ).exists(),
                        ).limit(1)
                    ):
                        counts['incompleteSectionVectors'] += 1
                        required.add('sections')
                counts['unpublished'] += len(required)
                counts['inFlight'] += len(active)
                missing = sorted(required - active)
                estimate = budget(note, missing)
                if args.apply and counts['tokens'] + estimate > args.max_embedding_tokens:
                    counts['paused'] += 1
                    break
                counts['tokens'] += estimate
                counts['missing'] += len(missing)
                if args.apply and missing:
                    counts['queued'] += len(await ensure_index_jobs(s, note, pipelines=missing, force=True))
                cursor = note.id
                counts['scanned'] += 1
        if args.cursor_file:
            fd = os.open(args.cursor_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, 'w') as f:
                os.fchmod(fd, 0o600)
                f.write(cursor)
        if counts['paused']:
            break
    return {**counts, "complete": (not args.after_note_id and not counts['paused']
                                  and counts['scanned'] < args.max_notes)}


def ready_for_cutover(result):
    # A target already queued is not missing, but may still be unreadable.
    return result['complete'] and not any(result.get(k, 0) for k in
        ('missing', 'unpublished', 'inFlight', 'stale', 'unknown', 'paused'))


async def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--user-id')
    p.add_argument('--after-note-id', default='')
    p.add_argument('--cursor-file', type=Path)
    p.add_argument('--batch-size', type=int, default=100)
    p.add_argument('--max-notes', type=int)
    p.add_argument('--max-embedding-tokens', type=int)
    p.add_argument('--apply', action='store_true')
    p.add_argument('--verify-all', action='store_true', help='read all owners from the start, fail on unpublished targets')
    args = p.parse_args()
    if args.verify_all and (args.user_id or args.apply or args.after_note_id or args.max_notes or args.cursor_file):
        p.error('verify-all requires a full read-only scan without a cursor, owner or note limit')
    if args.apply and (not args.user_id or not args.cursor_file or not args.max_notes
                       or args.max_embedding_tokens is None or args.max_embedding_tokens < 0):
        p.error('apply requires owner, cursor file and explicit non-negative budgets')
    if not 1 <= args.batch_size <= 100 or (args.max_notes is not None and args.max_notes <= 0):
        p.error('batch size 1..100 and positive max notes required')
    args.max_notes = sys.maxsize if args.verify_all else (args.max_notes or 10000)
    try:
        report = await reconcile(args)
        print(json.dumps(report))
        if args.verify_all and not ready_for_cutover(report):
            raise SystemExit(2)
    finally:
        await engine.dispose()


if __name__ == '__main__':
    asyncio.run(main())
