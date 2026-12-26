import asyncio
import os
import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import httpx
from sqlalchemy import delete, select

from app.database import AsyncSessionLocal as S, engine
from app.deps import get_current_user
from app.main import app
from app.models.db import IntegrationOutbox, User, UserSettings
from app.repositories.outbox import OutboxRepository


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "requires isolated database")
class ArchitectureDB(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        self.owners = []

    async def owner(self):
        uid = uuid4().hex
        self.owners.append(uid)
        async with S.begin() as s:
            s.add(User(id=uid, email=uid+"@example.invalid", display_name="test"))
        return uid

    async def asyncTearDown(self):
        async with S.begin() as s:
            await s.execute(delete(User).where(User.id.in_(self.owners)))

    async def test_concurrent_settings(self):
        from unittest.mock import patch
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for i in range(11):
                uid = await self.owner()
                with patch.dict(app.dependency_overrides, {get_current_user: lambda: SimpleNamespace(id=uid)}):
                    calls = [client.get("/api/settings") for _ in range(12)]
                    if i == 10:
                        calls.append(client.put("/api/settings", json={"memoryEnabled": False}))
                    self.assertEqual({r.status_code for r in await asyncio.gather(*calls)}, {200})
                    async with S() as s:
                        row = (await s.scalars(select(UserSettings).filter_by(user_id=uid))).one()
                        self.assertEqual(row.memory_enabled, i != 10)

    async def test_lease_recovery(self):
        uid = await self.owner()
        for topic in ("index.note.requested", "memory.retain.requested", "attachment.object.cleanup"):
            async with S.begin() as s:
                repo = OutboxRepository(s)
                queued = await repo.enqueue(topic=topic, aggregate_id=uid, aggregate_type="test", user_id=uid,
                                            payload={}, max_attempts=2, idempotency_key=uuid4().hex)
                first = await repo.claim_one(worker_id="first", stale_seconds=3)
                self.assertEqual(queued.id, first.id)
                self.assertTrue(await repo.heartbeat(first))
                first.heartbeat_at = datetime.utcnow() - timedelta(minutes=1)
            async with S.begin() as s:
                repo = OutboxRepository(s)
                second = await repo.claim_one(worker_id="second", stale_seconds=3)
                self.assertEqual(second.attempts, 2)
                self.assertFalse(await repo.succeed(first))
                self.assertFalse(await repo.heartbeat(first))
            future = datetime.utcnow() + timedelta(minutes=1)
            async with S.begin() as holder:
                await holder.get(IntegrationOutbox, second.id, with_for_update=True)
                async with S.begin() as s:
                    self.assertEqual(await OutboxRepository(s).expire(3, now=future), 0)
            async with S.begin() as s:
                repo = OutboxRepository(s)
                self.assertEqual(await repo.expire(3, now=future), 1)
                self.assertFalse(await repo.succeed(second))
                self.assertEqual((await s.get(IntegrationOutbox, second.id)).status, "dead")

    async def test_paused_retain(self):
        from unittest.mock import patch
        from app.config import cfg
        from app.memory.gateway import MemoryGateway
        from app.models.db import MemorySource, MemoryWriteAttempt
        from app.providers.memory_registry import MEMORY_ENGINES
        from app.services.user_settings import update_user_memory_enabled
        from app.workers.outbox_worker import _process_one
        uid = await self.owner()
        started, resume = asyncio.Event(), asyncio.Event()
        external = set()

        class Slow:
            name = 'hindsight'

            async def ensure_bank(self, *args):
                pass

            async def retain(self, owner, *, source_id, **kw):
                started.set()
                await resume.wait()
                external.add(source_id)

            async def list(self, *args, **kw):
                return []

            async def delete_source(self, owner, key):
                external.discard(key)

        with patch.dict(MEMORY_ENGINES, {"hindsight": Slow}), patch.object(cfg, "MEMORY_ENGINE", "hindsight"):
            async with S.begin() as s:
                src = await MemoryGateway(Slow()).enqueue_source(
                    s, uid, "test", source_key="case", state={}, metadata={}, trace_id=None)
            before = engine.pool.checkedout()
            task = asyncio.create_task(_process_one())
            try:
                await asyncio.wait_for(started.wait(), 8)
                self.assertEqual(engine.pool.checkedout(), before)
                async with S.begin() as s:
                    await asyncio.wait_for(update_user_memory_enabled(s, uid, False), 3)
                await asyncio.sleep(4.1)
            finally:
                resume.set()
                await task
            self.assertNotIn(src.id, external)
            self.assertEqual(len(external), 1)
            for _ in range(3):
                if not await _process_one():
                    break
            self.assertFalse(external)
            async with S() as s:
                self.assertNotEqual((await s.get(MemorySource, src.id)).status, "stored")
                self.assertEqual(await s.scalar(select(MemoryWriteAttempt.status).filter_by(user_id=uid)), "cleaned")

    async def test_dialogue_documents(self):
        from unittest.mock import patch
        from app.config import cfg
        from app.memory.gateway import MemoryGateway
        from app.memory.resolution import Change
        from app.models.db import MemorySource
        from app.providers.memory_registry import MEMORY_ENGINES
        from app.workers.outbox_worker import _process_one
        from tests.test_memory_engine_boundary import ReferenceEngine
        uid = await self.owner()
        provider = ReferenceEngine()
        change = Change(content="常住宁波", key="profile.city", type="personal_info", label="城市",
                        value="宁波", evidence="我现在住宁波")

        async def resolve(*args):
            self.assertEqual(engine.pool.checkedout(), 0)
            return [change]

        with patch.dict(MEMORY_ENGINES, {"reference": lambda: provider}), patch.object(cfg, "MEMORY_ENGINE", "reference"), patch("app.memory.resolution.resolve", resolve):
            gateway = MemoryGateway(provider)
            async with S.begin() as s:
                src = await gateway.enqueue_source(s, uid, "我现在住宁波", source_key="case", state={},
                                                   metadata={"dialogue": True}, trace_id=None)
            self.assertTrue(await _process_one())
            async with S() as s:
                self.assertEqual((await s.get(MemorySource, src.id)).status, "organized")
                child = await s.scalar(select(MemorySource).filter_by(user_id=uid, status="stored"))
                self.assertTrue(child.engine_document_id)
                self.assertNotEqual(child.engine_document_id, child.id)
            facts = await gateway.read(uid)
            self.assertEqual([f.source_ref for f in facts], [child.id])
            await gateway.delete(uid, facts[0].id)
            self.assertTrue(await _process_one())
            self.assertEqual(await gateway.read(uid), [])
            self.assertEqual(await provider.list(uid), [])

    async def test_page_cursor(self):
        from app.models.db import Note
        from app.routers.notes import list_notes
        from fastapi import HTTPException
        uid, other = await self.owner(), await self.owner()
        async with S.begin() as s:
            for i in range(5):
                s.add(Note(id=uid+str(i), title=str(i), user_id=uid, content="private", is_pinned=i == 0))
        async def page(cursor=None, owner=uid, scope="active"):
            return await list_notes(False, SimpleNamespace(id=owner), False, scope, 2, cursor)
        first = await page()
        self.assertEqual(first["notes"][0]["title"], "0")
        self.assertNotIn("content", first["notes"][0])
        second = await page(first["nextCursor"])
        self.assertEqual(second, await page(first["nextCursor"]))
        third = await page(second["nextCursor"])
        self.assertIsNone(third["nextCursor"])
        self.assertEqual(len({n["id"] for r in (first, second, third) for n in r["notes"]}), 5)
        for owner, scope in ((other, "active"), (uid, "trash")):
            with self.assertRaises(HTTPException) as error:
                await page(first["nextCursor"], owner, scope)
            self.assertEqual(error.exception.status_code, 400)
        async with S.begin() as s:
            (await s.get(Note, uid+"0")).title = "modified"
        with self.assertRaises(HTTPException) as error:
            await page(second["nextCursor"])
        self.assertEqual(error.exception.status_code, 409)

    async def test_delayed_rule_and_source_mapping(self):
        from unittest.mock import patch
        from fastapi import HTTPException
        from app.config import cfg
        from app.memory.gateway import MemoryGateway
        from app.models.db import MemorySource
        from app.providers.memory_registry import MEMORY_ENGINES
        from app.routers import memory_console as console
        from app.workers.outbox_worker import _process_one
        from tests.test_memory_engine_boundary import ReferenceEngine

        uid = await self.owner()
        user = SimpleNamespace(id=uid)
        started, release = asyncio.Event(), asyncio.Event()

        class Provider(ReferenceEngine):
            async def ensure_bank(self, owner, mission):
                if not started.is_set():
                    started.set()
                    await release.wait()
                await super().ensure_bank(owner, mission)

        provider = Provider()
        with (patch.dict(MEMORY_ENGINES, {"reference": lambda: provider}),
              patch.object(cfg, "MEMORY_ENGINE", "reference")):
            gateway = MemoryGateway(provider)
            async with S.begin() as s:
                stale = await gateway.enqueue_source(s, uid, "old", source_key="old",
                                                     state={}, metadata={}, trace_id=None)
            task = asyncio.create_task(_process_one())
            try:
                await asyncio.wait_for(started.wait(), 8)
                self.assertEqual(engine.pool.checkedout(), 0)
                change = console.RuleInput(mission="new rule", expectedVersion=1)
                self.assertEqual(await asyncio.wait_for(console.rules(change, user), 3), {"version": 2})
                with self.assertRaises(HTTPException) as conflict:
                    await console.rules(change, user)
                self.assertEqual(conflict.exception.status_code, 409)
            finally:
                release.set()
                await task
            self.assertEqual(provider.missions[uid], "new rule")
            self.assertFalse(provider.documents)
            async with S.begin() as s:
                current = await gateway.enqueue_source(s, uid, "new", source_key="new",
                    state={"ruleVersion": 2}, metadata={}, trace_id=None)
            for _ in range(6):
                if not await _process_one():
                    break
            async with S() as s:
                self.assertNotEqual((await s.get(MemorySource, stale.id)).status, "stored")
            detail = await console.source(current.id, user)
            self.assertEqual(detail["document"], {"id": current.id, "content": "new"})
            self.assertEqual(len(provider.documents), 1)
            self.assertEqual((await console.overview(user))["history"][0]["version"], 1)
            with self.assertRaises(HTTPException):
                await console.source(current.id, SimpleNamespace(id=await self.owner()))

    async def test_diagnostics_distinguish_pool_model_and_queue(self):
        from unittest.mock import AsyncMock, patch
        from sqlalchemy.ext.asyncio import create_async_engine
        from app.database import TimedPool
        from app.services import ai, observability as metrics

        uid = await self.owner()
        small = create_async_engine(engine.url, poolclass=TimedPool, pool_size=1, max_overflow=0)
        self.addAsyncCleanup(small.dispose)

        async def wait_for_slot():
            async with small.connect():
                pass

        async def slow_model(body):
            await asyncio.sleep(0.08)
            yield ai.cached_delta("reply")
            yield ai.cached_stop_delta()

        with patch.dict(metrics._domain_duration_samples_ms, {}, clear=True):
            async with small.connect():
                waiter = asyncio.create_task(wait_for_slot())
                await asyncio.sleep(0.10)
                self.assertFalse(waiter.done())
            await waiter
            self.assertGreaterEqual(metrics.metrics_snapshot()["domains"]["database.acquire"]["p95Ms"], 60)
            with (patch.object(ai, "_stream_deepseek", slow_model),
                  patch.object(ai, "get_cached_ai_text", AsyncMock(return_value=None)),
                  patch.object(ai, "set_cached_ai_text", AsyncMock()),
                  patch.object(ai.cfg, "DEEPSEEK_API_KEY", "synthetic")):
                self.assertTrue([c async for c in ai.stream_chat(ai.ChatRequest(question="test"))])
            self.assertGreaterEqual(metrics.metrics_snapshot()["domains"]["provider.chat"]["p95Ms"], 60)
        async with S.begin() as s:
            job = await OutboxRepository(s).enqueue(topic="index.note.requested", aggregate_id=uid,
                         aggregate_type="test", user_id=uid, payload={}, idempotency_key=uuid4().hex)
            job.available_at = datetime.utcnow() - timedelta(minutes=12)
        snapshot = await metrics.architecture_snapshot(processes=100)
        self.assertGreaterEqual(snapshot["oldest_seconds"], 700)
        self.assertIn("delayed", snapshot["alerts"])
        self.assertIn("capacity", snapshot["alerts"])

    async def test_library_join_setting_is_transaction_local(self):
        from sqlalchemy import text
        from app.rag.pipeline.retrieval import _search_session

        async def strategy(note_id):
            async with _search_session(note_id) as s:
                return await s.scalar(text("SHOW enable_nestloop"))

        initial = await strategy("one")
        self.assertEqual(await strategy(None), "off")
        self.assertEqual(await strategy("one"), initial)
