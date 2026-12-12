"""Three phases: take a snapshot, do provider work, validate and publish."""
import asyncio
from datetime import datetime, timedelta
from weakref import WeakValueDictionary

from sqlalchemy import select

from app.database import AsyncSessionLocal as Session
from app.memory.control import control, lock_owner, uses_engine, effective_mission
from app.memory.documents import Documents
from app.memory.gateway import MemoryGateway
from app.models.db import IntegrationOutbox as Job, MemorySource as Source, MemoryWriteAttempt as Attempt
from app.providers.memory_registry import configured_engine
from app.repositories.outbox import OutboxRepository, owns
from app.utils import random_id


_rule_locks = WeakValueDictionary()


async def apply_current_rule(owner, provider):
    # Serialize provider updates within this process. A delayed delivery
    # always rereads the current mission, including after an external write.
    async with _rule_locks.setdefault(owner, asyncio.Lock()):
        async def read():
            async with Session() as session:
                _, state = await control(session, owner)
                return state.get("ruleVersion", 1), effective_mission(state)

        for _ in range(3):
            version, mission = await read()
            await provider.ensure_bank(owner, mission)
            if (version, mission) == await read():
                return mission
        raise RuntimeError("memory rule changed repeatedly")


async def sync_rules(claim):
    if claim.user_id != claim.aggregate_id or not await uses_engine(claim.user_id):
        raise ValueError("invalid memory rule target")
    await apply_current_rule(claim.user_id, configured_engine())
    async with Session.begin() as session:
        await OutboxRepository(session).succeed(claim)


class AttemptDocuments(Documents):
    def __init__(self, attempt, sources):
        super().__init__(configured_engine(attempt.engine))
        self.attempt = attempt
        self.bind(sources)

    async def ensure_bank(self, owner, mission):
        if owner != self.attempt.user_id or await apply_current_rule(owner, self.provider) != mission:
            raise RuntimeError("memory rule changed")

    async def delete_source(self, owner, source_id):
        # Old retain logic deletes a prior document first. This attempt starts empty.
        if source_id in self.ids:
            raise RuntimeError("cannot replace a published document")

    async def retain(self, owner, *, source_id, **kwargs):
        if owner != self.attempt.user_id or source_id in self.ids:
            raise RuntimeError("invalid write target")
        external = random_id()
        async with Session.begin() as s:
            row = await s.get(Attempt, self.attempt.id, with_for_update=True)
            if row.status != "executing":
                raise RuntimeError("lost memory attempt")
            row.external_ids = {**row.external_ids, source_id: external}
        self.ids[source_id] = external
        self.refs[external] = source_id
        await self.provider.retain(owner, source_id=external, **kwargs)


async def cleanup(claim):
    async with Session() as s:
        attempt = await s.get(Attempt, claim.aggregate_id)
        if not attempt or attempt.user_id != claim.user_id or attempt.status not in ("cleanup_pending", "cleaned"):
            raise ValueError("invalid cleanup attempt")
        ids = list(attempt.external_ids.values())
        if ids and await s.scalar(select(Source.id).where(
                Source.engine == attempt.engine, Source.engine_document_id.in_(ids)).limit(1)):
            raise RuntimeError("referenced attempt")
    for key in ids:
        await configured_engine(attempt.engine).delete_source(claim.user_id, key)
    async with Session.begin() as s:
        if not await OutboxRepository(s).succeed(claim):
            return
        row = await s.get(Attempt, attempt.id, with_for_update=True)
        row.status = "cleaned"


async def snapshot(session, owner):
    return {row.id: row for row in (await session.scalars(select(Source).filter_by(user_id=owner)
            .where(Source.status.in_(("stored", "queued", "deleted"))))).all()}


def versions(rows, affected):
    return {s.id: [s.status, s.updated_at.isoformat(), s.rule_version, s.generation, s.engine]
            for s in rows.values() if s.status != "queued" or s.id in affected}


async def retain(claim):
    owner = claim.user_id
    async with Session.begin() as s:
        item = await s.scalar(select(Job).where(*owns(claim)).with_for_update())
        if not item:
            return
        await lock_owner(s, owner)
        settings, state = await control(s, owner)
        rows = await snapshot(s, owner)
        source = rows.get(item.aggregate_id)
        repo = OutboxRepository(s)
        if not source or source.status != "queued":
            item.payload = {}
            await repo.succeed(claim)
            return
        if (not settings.memory_enabled or not await uses_engine(owner)
                or source.rule_version != state.get("ruleVersion", 1)
                or source.generation != state.get("generation", 0)
                or source.created_at.isoformat() <= state.get("contextSince", "")):
            source.status, item.payload = "skipped", {}
            await repo.succeed(claim)
            return
        if await s.scalar(select(Attempt.id).filter_by(user_id=owner).where(
                Attempt.status.in_(("prepared", "executing")))):
            item.status, item.attempts = "memory_pending", item.attempts - 1
            item.locked_by = item.locked_at = item.heartbeat_at = None
            item.available_at = datetime.utcnow() + timedelta(seconds=2)
            return
        from app.memory.resolution import input_segment
        segment = None
        version_snapshot = versions(rows, rows)
        if source.metadata_json.get("dialogue"):
            # The segment resolver marks consumed origins. Keep all edits detached
            # until the final account/claim check, including empty segments.
            with s.no_autoflush:
                segment = await input_segment(s, source, item.payload["content"], state)
        affected = [key for key, value in rows.items() if key == source.id or value.status == "empty"]
        for value in rows.values():
            s.expunge(value)
        expected = {k: v for k, v in version_snapshot.items() if v[0] != "queued" or k in affected}
        attempt = Attempt(id=random_id(), user_id=owner, engine=source.engine, status="executing",
                          outbox_id=item.id, locked_by=item.locked_by, locked_at=item.locked_at,
                          source_ids=affected, external_ids={}, expected_versions=expected)
        s.add(attempt)
    published = {key: row for key, row in rows.items() if row.status == "stored"}
    docs = AttemptDocuments(attempt, published)
    gateway = MemoryGateway(docs.provider)
    gateway.engine = docs
    children = []
    if segment is None:
        await gateway.retain_source(item, source, state, published)
    else:
        from app.memory.resolution import resolve_segment
        await resolve_segment(gateway, item, source, state, segment, children.append, published=published)

    async with Session.begin() as s:
        current = await s.scalar(select(Job).where(*owns(claim)).with_for_update())
        repo = OutboxRepository(s)
        if not current:
            await repo.abandon(claim, late=True)
            return
        await lock_owner(s, owner)
        settings, actual = await control(s, owner)
        latest = await snapshot(s, owner)
        row = await s.get(Attempt, attempt.id, with_for_update=True)
        if (row.status != "executing" or not settings.memory_enabled or state != actual
                or versions(latest, affected) != row.expected_versions or not await uses_engine(owner)):
            await repo.abandon(claim)
            await repo.fail(claim, code="MEMORY_CHANGED", message="Account or evidence changed")
            return
        for key in set(published).union(affected):
            staged = rows[key]
            result = latest[key]
            result.status, result.metadata_json = staged.status, staged.metadata_json
            result.engine_document_id = docs.ids.get(key)
        for child in children:
            child.engine_document_id = docs.ids[child.id]
            s.add(child)
        row.status = "published"
        current.payload = {}
        if not await repo.succeed(claim):
            raise RuntimeError("lost memory lease")
