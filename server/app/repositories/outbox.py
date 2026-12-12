from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.db import IntegrationOutbox
from app.utils import random_id

MANAGED_MEMORY_TOPICS = frozenset({
    "memory.rules.apply", "memory.attempt.cleanup", "memory.retain.requested", "memory.source.delete", "memory.legacy.review", "memory.chat.learn",
})


RUNNING = ("processing", "memory_processing", "attachment_processing")
PENDING = ("pending", "memory_pending", "attachment_pending")


def owns(item):
    return (IntegrationOutbox.id == item.id, IntegrationOutbox.status.in_(RUNNING),
            IntegrationOutbox.locked_by == item.locked_by, IntegrationOutbox.locked_at == item.locked_at)


class OutboxRepository:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def enqueue(
        self, *, topic: str, aggregate_type: str, aggregate_id: str,
        idempotency_key: str, payload: dict, user_id: str | None = None,
        trace_id: str | None = None, max_attempts: int = 8,
    ) -> IntegrationOutbox:
        values = dict(
            id=random_id(), user_id=user_id, topic=topic,
            aggregate_type=aggregate_type, aggregate_id=aggregate_id,
            idempotency_key=idempotency_key, payload=payload,
            trace_id=trace_id, max_attempts=max_attempts,
        )
        if topic in MANAGED_MEMORY_TOPICS:
            # Older NoteFlow workers claim every generic pending row but do not
            # understand these topics. Keep both ready and leased states distinct.
            values["status"] = "memory_pending"
        statement = insert(IntegrationOutbox).values(**values).on_conflict_do_nothing(
            index_elements=[IntegrationOutbox.idempotency_key]
        ).returning(IntegrationOutbox.id)
        inserted_id = await self.session.scalar(statement)
        key = inserted_id or idempotency_key
        query = select(IntegrationOutbox).where(
            IntegrationOutbox.id == key if inserted_id else IntegrationOutbox.idempotency_key == key
        )
        item = await self.session.scalar(query)
        if item is None:
            raise RuntimeError("outbox enqueue did not return a row")
        return item

    async def claim_one(self, *, worker_id: str, stale_seconds: int) -> IntegrationOutbox | None:
        now = datetime.utcnow()
        stale_at = now - timedelta(seconds=max(1, stale_seconds))
        item = await self.session.scalar(
            select(IntegrationOutbox)
            .where(
                IntegrationOutbox.attempts < IntegrationOutbox.max_attempts,
                or_(
                    IntegrationOutbox.status.in_(PENDING) & (IntegrationOutbox.available_at <= now),
                    IntegrationOutbox.status.in_(RUNNING) &
                    (func.coalesce(IntegrationOutbox.heartbeat_at, IntegrationOutbox.locked_at) < stale_at),
                ),
            )
            .execution_options(populate_existing=True)
            .order_by(IntegrationOutbox.available_at, IntegrationOutbox.created_at)
            .with_for_update(skip_locked=True)
            .limit(1)
        )
        if item is None:
            return None
        if item.topic == "memory.retain.requested" and item.locked_at:
            await self.abandon(item)
        item.status = "attachment_processing" if item.topic == "attachment.object.cleanup" else ("memory_processing" if item.topic in MANAGED_MEMORY_TOPICS else "processing")
        item.locked_by = worker_id
        item.locked_at = now
        item.heartbeat_at = now
        item.attempts += 1
        await self.session.flush()
        return item

    async def heartbeat(self, item):
        return await self._update(item, heartbeat_at=datetime.utcnow())

    async def _update(self, item, **values):
        if not item.locked_at or not item.locked_by:
            return False
        result = await self.session.execute(update(IntegrationOutbox).where(*owns(item)).values(**values)
                                            .execution_options(synchronize_session="fetch"))
        return result.rowcount == 1

    async def succeed(self, item):
        return await self._update(item, status="succeeded", processed_at=datetime.utcnow(),
                                  locked_by=None, locked_at=None, heartbeat_at=None, error_code=None, last_error=None)

    async def fail(self, item, *, code: str, message: str):
        changes = dict(error_code=code[:80], last_error=message[:2000], locked_by=None,
                       locked_at=None, heartbeat_at=None)
        if item.attempts >= item.max_attempts:
            changes.update(status="dead", processed_at=datetime.utcnow())
        else:
            changes["status"] = ("attachment_pending" if item.topic == "attachment.object.cleanup"
                                 else "memory_pending" if item.topic in MANAGED_MEMORY_TOPICS else "pending")
            changes["available_at"] = datetime.utcnow() + timedelta(seconds=min(300, 2 ** min(item.attempts, 8)))
        return await self._update(item, **changes)

    async def expire(self, stale_seconds, *, now=None):
        now = now or datetime.utcnow()
        last = func.coalesce(IntegrationOutbox.heartbeat_at, IntegrationOutbox.locked_at)
        rows = (await self.session.scalars(select(IntegrationOutbox).where(
            IntegrationOutbox.status.in_(RUNNING), last < now - timedelta(seconds=stale_seconds),
            IntegrationOutbox.attempts >= IntegrationOutbox.max_attempts
        ).order_by(last, IntegrationOutbox.id).limit(50).with_for_update(skip_locked=True)
            .execution_options(populate_existing=True))).all()
        for item in rows:
            if item.topic == "memory.retain.requested":
                await self.abandon(item)
            await self.fail(item, code="LEASE_EXHAUSTED", message="Outcome unknown after last attempt")
        return len(rows)

    async def abandon(self, item, *, late=False):
        from app.models.db import MemoryWriteAttempt as Attempt
        attempt = await self.session.scalar(select(Attempt).where(
            Attempt.outbox_id == item.id, Attempt.user_id == item.user_id, Attempt.locked_by == item.locked_by,
            Attempt.locked_at == item.locked_at).with_for_update())
        if not attempt or attempt.status == "published":
            return
        attempt.status = "cleanup_pending"
        token = random_id() if late else "initial"
        await self.enqueue(topic="memory.attempt.cleanup", aggregate_type="memory_attempt",
                           aggregate_id=attempt.id, user_id=item.user_id, payload={},
                           idempotency_key=f"cleanup:{attempt.id}:{token}")
