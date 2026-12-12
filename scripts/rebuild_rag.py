from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from sqlalchemy import select


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))


async def main_async(limit: int, no_embeddings: bool, force: bool) -> int:
    from app.config import cfg
    from app.database import AsyncSessionLocal, engine
    from app.models.db import Note
    from app.services.note_indexing import ensure_index_jobs
    from app.services.embeddings import embedding_enabled

    if no_embeddings and embedding_enabled():
        raise SystemExit("Select a worker profile with embeddings disabled first")
    counts = {"notes": 0, "active": 0}
    try:
        async with AsyncSessionLocal() as session:
            note_ids = list(
                (
                    await session.execute(
                        select(Note.id)
                        .where(Note.deleted_at.is_(None))
                        .order_by(Note.updated_at.desc())
                        .limit(max(1, min(limit, 10000)))
                    )
                ).scalars().all()
            )
        for note_id in note_ids:
            async with AsyncSessionLocal() as session:
                note = await session.scalar(select(Note).where(Note.id == note_id, Note.deleted_at.is_(None)).with_for_update())
                if note is None:
                    continue
                jobs = await ensure_index_jobs(session, note, pipelines=("rag",), force=force)
                await session.commit()
                counts["notes"] += 1
                counts["active"] += len(jobs)
        print(json.dumps(counts, ensure_ascii=False))
        return 0
    finally:
        await engine.dispose()


def main() -> int:
    parser = argparse.ArgumentParser(description="Rebuild the derived NoteFlow RAG index")
    parser.add_argument("--limit", type=int, default=10000)
    parser.add_argument("--no-embeddings", action="store_true")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()
    return asyncio.run(main_async(args.limit, args.no_embeddings, args.force))


if __name__ == "__main__":
    raise SystemExit(main())
