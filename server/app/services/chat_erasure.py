"""Preview and remove one owned conversation in a single database transaction."""
from __future__ import annotations

import hashlib
import hmac
import json

from fastapi import HTTPException
from sqlalchemy import delete, or_, select, text

from app.agent.langgraph_turn import _checkpoint_thread_id
from app.config import cfg
from app.database import AsyncSessionLocal
from app.memory.control import lock_owner
from app.memory.engine import MemoryUnavailable
from app.memory.portability import is_hindsight_copy
from app.models.db import (
    AgentCheckpoint, AgentRun, ChatMessage, ChatSession, IntegrationOutbox,
    MemorySource, MemoryWriteAttempt, RagQueryLog, UserMemory,
)
from app.repositories.outbox import RUNNING, OutboxRepository


async def _graph_data(db, sid, *, remove=False):
    # Both graphs use the application PostgreSQL database. Keep their writes,
    # blobs and checkpoint rows in the same rollback boundary as the chat.
    threads = {"chat": sid, "plan": _checkpoint_thread_id(sid)}
    rows = 0
    for table in ("checkpoint_writes", "checkpoint_blobs", "checkpoints"):
        if not await db.scalar(text("SELECT to_regclass(:name) IS NOT NULL"), {"name": table}):
            continue  # installation without a checkpointer
        where = f"FROM {table} WHERE thread_id IN (:chat, :plan)"
        if remove:
            await db.execute(text("DELETE " + where), threads)
        else:
            rows += await db.scalar(text("SELECT count(*) " + where), threads)
    return rows


async def _sources(db, owner, sid, runs):
    # A resolved claim references its own turn. Never walk predecessors,
    # canonical keys or similar text into another conversation.
    metadata = MemorySource.metadata_json
    roots = select(MemorySource.id).where(
        MemorySource.user_id == owner,
        or_(metadata["sessionId"].as_string() == sid, metadata["runId"].as_string().in_(runs)))
    rows = await db.scalars(select(MemorySource).where(
        MemorySource.user_id == owner,
        or_(MemorySource.id.in_(roots), metadata["turn"].as_string().in_(roots))
    ).order_by(MemorySource.id).with_for_update())
    return list(rows)


def _confirmation(snapshot):
    data = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"), default=str).encode()
    return hmac.new(cfg.JWT_SECRET.encode(), b"purge-chat/v1:" + data, hashlib.sha256).hexdigest()


async def erase_chat(owner: str, sid: str, confirmation: str | None = None) -> dict:
    busy = HTTPException(409, "对话或记忆正在处理，请稍后重新预览。")
    async with AsyncSessionLocal.begin() as db:
        try:
            await lock_owner(db, owner)
        except MemoryUnavailable:
            raise busy from None
        chat = await db.scalar(select(ChatSession).filter_by(user_id=owner, id=sid).with_for_update())
        if not chat:
            raise HTTPException(404, "找不到该对话。")
        # finish_agent_run locks a run before updating the session. Read the
        # committed status without waiting on that lock. A running turn blocks
        # deletion and the session lock already excludes new turns.
        runs = (await db.execute(select(AgentRun.id, AgentRun.status).filter_by(
            user_id=owner, session_id=sid).order_by(AgentRun.id))).all()
        if any(status == "running" for _, status in runs):
            raise busy
        run_ids = [key for key, _ in runs]
        messages = list(await db.scalars(select(ChatMessage.id).filter_by(
            user_id=owner, session_id=sid).order_by(ChatMessage.id)))
        checkpoints = (await db.execute(select(AgentCheckpoint.id, AgentCheckpoint.updated_at)
            .filter_by(user_id=owner, session_id=sid).order_by(AgentCheckpoint.id).with_for_update())).all()
        graph_rows = await _graph_data(db, sid)
        linked = await _sources(db, owner, sid, run_ids)
        sources = [s for s in linked if not (s.metadata_json or {}).get("manuallyEdited")]
        source_ids = {s.id for s in sources}
        attempts = await db.scalars(select(MemoryWriteAttempt).filter_by(user_id=owner).where(
            MemoryWriteAttempt.status.in_(("prepared", "executing"))))
        if any(source_ids.intersection(a.source_ids) for a in attempts):
            raise busy
        jobs = list(await db.scalars(select(IntegrationOutbox).filter_by(user_id=owner).where(or_(
            (IntegrationOutbox.topic == "memory.chat.learn") & IntegrationOutbox.aggregate_id.in_(run_ids),
            IntegrationOutbox.topic.in_(("memory.retain.requested", "memory.legacy.review"))
            & IntegrationOutbox.aggregate_id.in_(source_ids),
        )).order_by(IntegrationOutbox.id).with_for_update()))
        if any(job.status in RUNNING for job in jobs):
            raise busy
        copies = [m.id for m in await db.scalars(select(UserMemory).filter_by(user_id=owner)
                  .where(UserMemory.source_ref.in_(source_ids)).order_by(UserMemory.id).with_for_update())
                  if is_hindsight_copy(m)]
        external = {s.id for s in sources if s.status != "deleted"
                    and (s.engine_document_id or s.status == "stored")}
        signature = _confirmation([owner, sid, chat.updated_at, messages, run_ids, list(map(tuple, checkpoints)),
            graph_rows, [(s.id, s.updated_at, s.status, s.engine_document_id) for s in linked],
            [(job.id, job.status) for job in jobs], copies])
        if confirmation is None:
            return {"messages": len(messages), "runs": len(runs), "checkpoints": len(checkpoints),
                    "graphRows": graph_rows, "sources": len(sources), "copies": len(copies),
                    "jobs": len(jobs), "external": len(external), "confirmation": signature}
        if not hmac.compare_digest(signature, confirmation):
            raise HTTPException(409, "删除范围已变化，请重新预览。")

        for job in jobs:
            await db.delete(job)
        await db.execute(delete(UserMemory).where(UserMemory.user_id == owner, UserMemory.id.in_(copies)))
        for source in linked:
            meta = source.metadata_json or {}
            if meta.get("manuallyEdited"):
                # Preserve the independently edited value, detach old evidence.
                source.metadata_json = {k: v for k, v in meta.items() if k not in {
                    "evidence", "contextIds", "turn", "sessionId", "runId", "portableSourceText"}}
                continue
            source.status = "deleted"
            # Preserve the field barrier against delayed learning, never the text.
            source.metadata_json = {k: meta[k] for k in ("canonicalKey", "scope") if k in meta}
            if source.id in external:
                await OutboxRepository(db).enqueue(
                    topic="memory.source.delete", aggregate_type="memory_source", aggregate_id=source.id,
                    user_id=owner, idempotency_key=f"delete-source:{source.id}", payload={},
                    max_attempts=cfg.OUTBOX_MAX_ATTEMPTS)
        await db.execute(delete(RagQueryLog).where(RagQueryLog.user_id == owner, RagQueryLog.run_id.in_(run_ids)))
        await _graph_data(db, sid, remove=True)
        # Database foreign keys cascade to messages, runs, steps, traces and checkpoints.
        await db.execute(delete(ChatSession).filter_by(user_id=owner, id=sid))
    if external:
        from app.workers.outbox_worker import notify_outbox_worker
        notify_outbox_worker()
    return {"deleted": True, "externalQueued": len(external)}
