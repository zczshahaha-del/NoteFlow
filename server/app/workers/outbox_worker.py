from __future__ import annotations

import asyncio
from contextlib import suppress
from sqlalchemy import select
import logging
import os
import socket
import uuid

from app.services.ai_budget import ai_account
from app.config import cfg
from app.database import AsyncSessionLocal
from app.observability.context import structured_log, trace_scope
from app.repositories.outbox import OutboxRepository, owns
from app.services.outbox import dispatch_outbox
from app.services.observability import record_metric

logger = logging.getLogger(__name__)
_task: asyncio.Task | None = None
_stop: asyncio.Event | None = None
_wake: asyncio.Event | None = None
_worker_id = f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"


def notify_outbox_worker() -> None:
    if _wake is not None:
        _wake.set()


async def _heartbeat(item):
    while True:
        await asyncio.sleep(max(0.2, cfg.OUTBOX_STALE_SECONDS / 3))
        async with AsyncSessionLocal.begin() as s:
            if not await OutboxRepository(s).heartbeat(item):
                return


async def _dispatch(claim):
    if claim.topic == "memory.rules.apply":
        from app.memory.attempts import sync_rules
        return await sync_rules(claim)
    if claim.topic == "memory.attempt.cleanup":
        from app.memory.attempts import cleanup
        return await cleanup(claim)
    if claim.topic == "memory.retain.requested":
        from app.memory.attempts import retain
        return await retain(claim)
    async with AsyncSessionLocal.begin() as session:
        item = await session.scalar(select(type(claim)).where(*owns(claim)))
        if not item:
            return
        await dispatch_outbox(session, item)
        if not await OutboxRepository(session).succeed(claim):
            raise RuntimeError("outbox lease lost")


async def _process_one() -> bool:
    async with AsyncSessionLocal.begin() as session:
        item = await OutboxRepository(session).claim_one(worker_id=_worker_id, stale_seconds=cfg.OUTBOX_STALE_SECONDS)
    if item is None:
        return False
    with trace_scope(trace_id=item.trace_id or "", worker=_worker_id):
        task = asyncio.create_task(_heartbeat(item))
        try:
            with ai_account(item.user_id):
                await _dispatch(item)
            record_metric("outbox", "dispatch")
        except Exception as exc:
            async with AsyncSessionLocal.begin() as session:
                if item.topic == "memory.retain.requested":
                    await OutboxRepository(session).abandon(item, late=True)
                await OutboxRepository(session).fail(item, code=type(exc).__name__, message=type(exc).__name__)
            record_metric("outbox", "dispatch", status="failed")
            structured_log(logger, logging.WARNING, "outbox_failed", outbox_id=item.id,
                           topic=item.topic, error=type(exc).__name__)
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await task
        return True


async def _loop() -> None:
    assert _stop is not None and _wake is not None
    loop = asyncio.get_running_loop()
    next_review_scan = next_expiry = 0.0
    while not _stop.is_set():
        try:
            if loop.time() >= next_expiry:
                async with AsyncSessionLocal.begin() as session:
                    await OutboxRepository(session).expire(cfg.OUTBOX_STALE_SECONDS)
                next_expiry = loop.time() + 30
            if loop.time() >= next_review_scan:
                next_review_scan = loop.time() + 15
                from app.providers.memory_registry import uses_legacy_index
                if not uses_legacy_index():
                    from app.memory.legacy_review import enqueue_pending_reviews
                    async with AsyncSessionLocal() as session, session.begin():
                        await enqueue_pending_reviews(session)
            if await _process_one():
                continue
        except asyncio.CancelledError:
            break
        except Exception as exc:
            structured_log(logger, logging.ERROR, "outbox_iteration_failed", error=type(exc).__name__)
        _wake.clear()
        try:
            await asyncio.wait_for(_wake.wait(), timeout=max(1, cfg.OUTBOX_POLL_SECONDS))
        except asyncio.TimeoutError:
            pass


async def start_outbox_worker() -> None:
    global _task, _stop, _wake
    if not cfg.OUTBOX_WORKER_ENABLED or (_task and not _task.done()):
        return
    _stop, _wake = asyncio.Event(), asyncio.Event()
    _task = asyncio.create_task(_loop(), name="noteflow-outbox-worker")


async def stop_outbox_worker() -> None:
    global _task
    if _stop is not None:
        _stop.set()
    if _wake is not None:
        _wake.set()
    if _task is not None:
        try:
            await asyncio.wait_for(_task, timeout=5)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            _task.cancel()
        _task = None
