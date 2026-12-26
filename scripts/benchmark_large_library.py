"""Local PostgreSQL benchmark with isolated, automatically removed synthetic notes."""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import math
import statistics
import sys
import time
import uuid
from datetime import datetime, timezone
from unittest.mock import patch

import httpx
from sqlalchemy import delete, func, insert, select, update

from app.config import cfg
from app.database import AsyncSessionLocal, engine
from app.deps import CurrentUser, get_current_user
from app.main import app
from app.models.db import Note, RagIndexState, RagNode, User
from app.rag.pipeline import retrieval, bm25_cache
from app.services.note_indexing import profile
import resource


def _stats(samples: list[float]) -> dict:
    return {
        "samples": len(samples),
        "p50Ms": round(statistics.median(samples), 2),
        "p95Ms": round(sorted(samples)[math.ceil(len(samples) * 0.95) - 1], 2),
    }


async def benchmark(count: int, repeats: int, overflow="") -> dict:
    if cfg.ENVIRONMENT == "production" or cfg.DB_HOST not in {"localhost", "127.0.0.1", "::1"}:
        raise RuntimeError("Run only against local development PostgreSQL")
    owner_id = f"bench-library-{uuid.uuid4().hex}"
    user = CurrentUser(id=owner_id, email=f"{owner_id}@local.test", display_name="合成知识库压测")
    target_id = f"{owner_id}-{count - 1}"
    marker = "NFBENCHZEUS24391"
    fixture_created = False
    result = {"notes": count, "ragChunks": count * 3}
    try:
        async with AsyncSessionLocal.begin() as session:
            session.add(User(id=user.id, email=user.email, display_name=user.display_name))
            await session.flush()
            for start in range(0, count, 100):
                notes, states, chunks = [], [], []
                for index in range(start, min(start + 100, count)):
                    note_id = f"{owner_id}-{index}"
                    title = f"合成笔记 {index:04d}"
                    source = f"source-{index}"
                    body_parts = [
                        f"## Section {part}\n\n" + ("ordinary archive notes about plans, measurements and reports. " * (9 if count > 1000 else 20))
                        for part in range(3)
                    ]
                    if overflow == "chars":
                        body_parts[0] += "a" * (4000001 // count + 1)
                    if overflow == "nodes" and index == 0:
                        body_parts.append("overflow")
                    if note_id == target_id:
                        body_parts[-1] += f"\n\n{marker} belongs to the last note."
                    notes.append(dict(id=note_id, user_id=user.id, title=title, content="\n\n".join(body_parts)))
                    states.append(dict(note_id=note_id, user_id=user.id, source_version=source, status="indexed", node_count=len(body_parts), published_revision=1, published_profile=profile(True)))
                    chunks.extend(dict(
                        id=f"{note_id}-{part}", note_id=note_id, user_id=user.id, section_key=f"section-{part}",
                        node_index=part, section_path=[f"Section {part}"], content=body, content_hash=f"hash-{index}-{part}",
                        source_version=source, parser_version="benchmark", chunker_version="benchmark", active=True,
                        node_metadata={"start_line": part * 4 + 1, "end_line": part * 4 + 4},
                    ) for part, body in enumerate(body_parts))
                await session.execute(insert(Note), notes)
                await session.execute(insert(RagIndexState), states)
                await session.execute(insert(RagNode), chunks)
        fixture_created = True
        with patch.dict(app.dependency_overrides, {get_current_user: lambda: user}):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://bench") as client:
                catalog = (await client.get("/api/categories")).json()["catalogVersion"]
                for name, url, includes_content in (
                    ("firstPage", f"/api/notes?scope=active&limit=200&includeContent=false&catalogVersion={catalog}", False),
                    ("legacyFirstPage", "/api/notes?scope=active&limit=200&includeContent=false", False),
                    ("metadataList", "/api/notes?includeDeleted=true&includeContent=false", False),
                    ("legacyFullList", "/api/notes?includeDeleted=true", True),
                ):
                    latencies = []
                    for _ in range(repeats):
                        start = time.perf_counter()
                        response = await client.get(url)
                        latencies.append((time.perf_counter() - start) * 1000)
                        response.raise_for_status()
                    rows = response.json()["notes"]
                    assert len(rows) == (min(count, 200) if name in ("firstPage", "legacyFirstPage") else count) and all(("content" in r) == includes_content for r in rows)
                    result[name] = {**_stats(latencies), "responseBytes": len(response.content)}
                detail = await client.get(f"/api/notes/{target_id}")
                assert marker in detail.json()["note"]["content"]
                literal = []
                for _ in range(repeats):
                    start = time.perf_counter()
                    response = await client.post("/api/notes/search", json={"query": marker, "mode": "literal", "limit": 10})
                    literal.append((time.perf_counter() - start) * 1000)
                    response.raise_for_status()
                    assert {item["noteId"] for item in response.json()["results"]} == {target_id}
                result["literalSearch"] = _stats(literal)

        before = bm25_cache.build_count
        async def query(i):
            start = time.perf_counter()
            found = await retrieval.retrieve_candidates(user.id, f"{marker} probe{i}", limit=8)
            return (time.perf_counter() - start) * 1000, found

        result.update(overflow=overflow, ragChunks=count*3 + int(overflow == "nodes"))
        cold = await asyncio.gather(*(query(i) for i in range(12)))
        result["cold"] = _stats([ms for ms, _ in cold])
        result["firstCompletedMs"] = round(min(ms for ms, _ in cold), 2)
        result["coldHits"] = sum(bool(r.candidates and r.candidates[0].note_id == target_id) for _, r in cold)
        result["coldTimeouts"] = sum(r.trace["channels"]["bm25"]["status"] == "timeout" for _, r in cold)
        if bm25_cache.building:
            await asyncio.gather(*list(bm25_cache.building.values()), return_exceptions=True)
        result["builds"] = bm25_cache.build_count - before
        assert result["builds"] == (0 if overflow else 1), result
        warm = [await query(i + 12) for i in range(repeats)]
        result["warm"] = _stats([ms for ms, _ in warm])
        result["warmTimeouts"] = sum(any(v["status"] == "timeout" for v in r.trace["channels"].values())
                                     for _, r in warm)
        result["warmHits"] = sum(bool(r.candidates and r.candidates[0].note_id == target_id and
                                    ("literal" if overflow else "bm25") in r.candidates[0].channels) for _, r in warm)
        result["peakMiB"] = round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss /
                                  (1024**2 if sys.platform == "darwin" else 1024), 2)
        assert result["warmHits"] == repeats, result
        async with AsyncSessionLocal.begin() as session:
            await session.execute(update(Note).where(Note.id == target_id, Note.user_id == owner_id).values(
                deleted_at=datetime.now(timezone.utc).replace(tzinfo=None)))
        assert all(item.note_id != target_id for item in (await query(-1))[1].candidates)
        result["deletedNoteExcludedAfterWarmSearch"] = True
    finally:
        retrieval._BM25_CORPORA.pop((owner_id, None), None)
        if fixture_created:
            async with AsyncSessionLocal.begin() as session:
                await session.execute(delete(User).where(User.id == owner_id))
                assert not await session.scalar(select(func.count()).select_from(Note).where(Note.user_id == owner_id))
    return result


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notes", type=int, default=1000, choices=range(10, 2001), metavar="10..2000")
    parser.add_argument("--repeats", type=int, default=15, choices=range(3, 101), metavar="3..100")
    parser.add_argument("--overflow", choices=("nodes", "chars"), default="")
    args = parser.parse_args()
    if args.overflow == "nodes" and args.notes != 2000:
        parser.error("--overflow nodes requires 2000 notes")
    cfg.RAG_VECTOR_ENABLED = False
    cfg.EMBEDDING_API_KEY = ""
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("app.services.observability").setLevel(logging.WARNING)
    try:
        print(json.dumps(await benchmark(args.notes, args.repeats, args.overflow), ensure_ascii=False, indent=2))
    finally:
        await bm25_cache.shutdown()
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
