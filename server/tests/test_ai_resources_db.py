"""Use an isolated migrated PostgreSQL database. No real model calls."""
import asyncio
from contextlib import nullcontext
import os
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, select

from app.config import cfg
from app.database import AsyncSessionLocal as S, engine
from app.deps import CurrentUser
from app.models.db import Note, NoteEditPreview, User
from app.routers import edits, notes
from app.services import ai
from app.services.ai_budget import ai_account, provider_attempt
from app.models.db import AiAllowance

ANSWER = SimpleNamespace(new_content="改后", change_summary=["润色"])


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "requires isolated PostgreSQL")
class ResourcesTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        uid = uuid4().hex
        self.user = CurrentUser(id=uid, email=uid + "@local.test", display_name="test")
        self.note_id = uuid4().hex
        async with S.begin() as db:
            db.add(User(id=uid, email=self.user.email, display_name="test"))
            await db.flush()
            db.add(Note(id=self.note_id, user_id=uid, title="测试", content="初稿"))
        self.payload = edits.EditPreviewPayload(noteId=self.note_id, targetType="note",
            instruction="润色整篇", idempotencyKey="first", memoryEnabled=False)
        self.memory_counts = []

        async def memory(**kwargs):
            self.memory_counts.append(engine.pool.checkedout())
            return ""

        self.enterContext(patch.object(edits.MemoryContextService, "context", AsyncMock(side_effect=memory)))

    async def asyncTearDown(self):
        async with S.begin() as db:
            await db.execute(delete(User).where(User.id == self.user.id))

    async def create(self):
        return await edits.create_edit_preview(self.payload, self.user)

    async def delayed(self, operation, call, concurrent):
        entered, release = asyncio.Event(), asyncio.Event()
        samples = []
        async def pause(**kwargs):
            samples.append(engine.pool.checkedout())
            entered.set()
            await asyncio.wait_for(release.wait(), 5)
            return ANSWER
        baseline = engine.pool.checkedout()
        with patch.object(edits, operation, pause):
            job = asyncio.create_task(call())
            try:
                await asyncio.wait_for(entered.wait(), 3)
                await asyncio.wait_for(concurrent(job), 3)
            finally:
                release.set()
                result, = await asyncio.gather(job, return_exceptions=True)
        self.assertEqual((self.memory_counts[-1], samples[0]), (baseline, baseline))
        return result

    async def save(self, job):
        await notes.update_note(self.note_id, notes.NoteUpdatePayload(
            content="人工修改", expectedContentHash=notes._content_hash("初稿")), self.user)

    async def test_slow_create_releases_pool_and_rejects_stale_result(self):
        result = await self.delayed("generate_edit_preview", self.create, self.save)
        self.assertIsInstance(result, HTTPException)
        self.assertEqual(result.status_code, 409)
        async with S() as db:
            self.assertIsNone(await db.scalar(select(NoteEditPreview).filter_by(user_id=self.user.id)))
            self.assertEqual((await db.get(Note, self.note_id)).content, "人工修改")

    async def test_revision_loses_to_manual_note_change(self):
        with patch.object(edits, "generate_edit_preview", AsyncMock(return_value=ANSWER)):
            key = (await self.create())["preview"]["id"]
        async def revise():
            return await edits.revise_preview(key, edits.RevisePreviewPayload(instruction="缩短"), self.user)
        result = await self.delayed("revise_edit_preview", revise, self.save)
        self.assertIsInstance(result, HTTPException)
        self.assertEqual(result.status_code, 409)

    async def test_cancelling_allows_same_key_and_finished_request_replays(self):
        async def cancel(job):
            job.cancel()
        result = await self.delayed("generate_edit_preview", self.create, cancel)
        self.assertIsInstance(result, asyncio.CancelledError)
        with patch.object(edits, "generate_edit_preview", AsyncMock(return_value=ANSWER)) as model:
            first = await self.create()
            self.assertEqual((await self.create())["preview"], first["preview"])
            self.assertEqual(model.await_count, 1)

    async def test_selection_wait_uses_no_connection(self):
        async def rewrite():
            return await edits.rewrite_selection(edits.QuickSelectionPayload(
                noteId=self.note_id, selectedMarkdown="初稿"), self.user)
        result = await self.delayed("generate_edit_preview", rewrite, self.save)
        self.assertEqual(result["newContent"], "改后")

    async def test_batch_must_finish_both_generation_and_review(self):
        import httpx
        from app.memory.context import MemoryContextService
        from app.models.db import NoteDraft, NoteDraftSection
        from app.services import draft_worker

        client = httpx.AsyncClient
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "offline"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", False))
        self.enterContext(patch.object(MemoryContextService, "enabled", AsyncMock(return_value=False)))
        for reasons in [("length", "length"), ("stop", "length"), ("stop", "stop"), ("error",)]:
            with self.subTest(reasons=reasons):
                uid, did, sid = self.user.id, uuid4().hex, uuid4().hex
                async with S.begin() as db:
                    db.add(NoteDraft(id=did, user_id=uid, title="教案", topic="教学目标",
                                     draft_config={}, status="generating"))
                    await db.flush()
                    db.add(NoteDraftSection(id=sid, draft_id=did, user_id=uid, title="目标",
                        outline_text="学习目标", content="已有可用正文", status="generating", generation_key="claim"))

                calls = []
                def respond(request):
                    reason = reasons[len(calls)]
                    calls.append(reason)
                    if reason == "error":
                        return httpx.Response(400, text="PRIVATE_MODEL_ECHO")
                    text = "正文未完" if reason == "length" else "完整正文"
                    return httpx.Response(200, json={"choices": [
                        {"finish_reason": reason, "message": {"content": text}}
                    ]})

                with patch.object(ai.httpx, "AsyncClient",
                                  lambda **kw: client(transport=httpx.MockTransport(respond), **kw)):
                    with self.assertLogs(draft_worker.logger, level="ERROR") if "error" in reasons else nullcontext() as log:
                        await draft_worker._run_claim(did, sid, "claim")
                async with S() as db:
                    saved = await db.get(NoteDraftSection, sid)
                    if "error" in reasons:
                        from app.routers import drafts
                        row = await db.get(NoteDraft, did)
                        raw = row.draft_config
                        response = await drafts.get_draft(did, self.user)
                        self.assertEqual((saved.status, saved.content), ("failed", "已有可用正文"))
                        self.assertNotIn("PRIVATE_MODEL_ECHO", str((raw, response, log.output)))
                        self.assertTrue(raw["generationJob"]["error"])
                        row.draft_config = {"generationJob": {"error": "PRIVATE_MODEL_ECHO"}}
                        await db.commit()
                        self.assertNotIn("PRIVATE_MODEL_ECHO", str(await drafts.get_draft(did, self.user)))
                    elif "length" in reasons:
                        self.assertEqual((saved.status, saved.content), ("failed", "已有可用正文"))
                        self.assertIn("长度上限", (await db.get(NoteDraft, did)).draft_config["generationJob"]["error"])
                    else:
                        self.assertEqual(saved.status, "generated")
                        self.assertIn("完整正文", saved.content)
                self.assertEqual(calls, list(reasons[:1] if reasons[0] == "length" else reasons))

    async def test_daily_limit_does_not_start_a_second_model_request(self):
        client = AsyncMock()
        client.__aenter__.return_value = client
        client.post.return_value = SimpleNamespace(status_code=200, json=lambda: {
            "choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]})
        async def model(**kwargs):
            await ai.complete_chat([{"role": "user", "content": "x" * 180}], max_tokens=100)
            return ANSWER
        with (patch.object(cfg, "AI_INTERACTIVE_DAILY_UNITS", 1000),
              patch.object(cfg, "DEEPSEEK_API_KEY", "synthetic"),
              patch.object(ai.httpx, "AsyncClient", return_value=client),
              patch.object(ai, "get_cached_ai_text", AsyncMock(return_value=None)),
              patch.object(edits, "generate_edit_preview", model)):
            await self.create()
            self.payload.idempotencyKey = "second"
            with self.assertRaises(HTTPException) as blocked:
                await self.create()
            self.assertEqual(blocked.exception.status_code, 429)
            self.assertEqual(client.post.await_count, 1)

    async def test_duplicate_while_generating_does_not_start_another_call(self):
        async def duplicate(job):
            with patch.object(edits, "generate_edit_preview", AsyncMock(return_value=ANSWER)) as model:
                with self.assertRaises(HTTPException) as duplicate:
                    await self.create()
                self.assertEqual(duplicate.exception.status_code, 409)
                model.assert_not_awaited()
        result = await self.delayed("generate_edit_preview", self.create, duplicate)
        self.assertEqual(result["preview"]["newContent"], "改后")

    async def test_lease_renewal_does_not_charge_or_resurrect_abandoned_slots(self):
        from app.services import ai_budget
        key = (self.user.id, "interactive")
        with ai_account(*key), patch.object(cfg, "AI_INTERACTIVE_CONCURRENCY", 1), \
                patch.object(ai_budget, "LEASE_SECONDS", 0.3):
            async with provider_attempt({"input": ["一"]}):
                async with S() as db:
                    initial = await db.get(AiAllowance, key)
                await asyncio.sleep(0.5)
                with self.assertRaises(HTTPException) as denied:
                    async with provider_attempt({"input": ["二"]}):
                        pass
                self.assertEqual(denied.exception.status_code, 429)
                async with S() as db:
                    renewed = await db.get(AiAllowance, key)
                    self.assertEqual(renewed.units, initial.units)
                    self.assertEqual(renewed.leases.keys(), initial.leases.keys())
            async with S.begin() as db:
                row = await db.get(AiAllowance, key)
                self.assertEqual(row.leases, {})
                row.leases = {"call:expired": ["dead", 0]}
            async with provider_attempt({"input": ["三"]}):
                async with S() as db:
                    self.assertNotIn("call:expired", (await db.get(AiAllowance, key)).leases)

    async def test_lost_lease_stops_call_and_does_not_release_successor(self):
        from app.services import ai_budget
        key = (self.user.id, "interactive")
        with ai_account(*key), patch.object(ai_budget, "LEASE_SECONDS", 0.3):
            with self.assertRaises(HTTPException) as lost:
                async with provider_attempt({"input": ["一"]}):
                    async with S.begin() as db:
                        row = await db.get(AiAllowance, key, with_for_update=True)
                        row.leases = {next(iter(row.leases)): ["other", 9999999999]}
                    await asyncio.sleep(1)
            self.assertEqual(lost.exception.status_code, 503)
            async with S() as db:
                self.assertEqual(list((await db.get(AiAllowance, key)).leases.values()), [["other", 9999999999]])

    async def test_slots_are_shared_across_tasks_and_released_on_cancel(self):
        started = asyncio.Event()
        async def hold():
            async with provider_attempt({"input": ["一"]}):
                started.set()
                await asyncio.Event().wait()

        with ai_account(self.user.id, "interactive"), patch.object(cfg, "AI_INTERACTIVE_CONCURRENCY", 1):
            task = asyncio.create_task(hold())
            try:
                await asyncio.wait_for(started.wait(), 3)
                self.assertEqual(engine.pool.checkedout(), 0)
                with self.assertRaises(HTTPException) as busy:
                    async with provider_attempt({"input": ["二"]}):
                        self.fail("concurrent request entered")
                self.assertEqual(busy.exception.status_code, 429)
                with ai_account(self.user.id):
                    async with provider_attempt({"input": ["后台"]}):
                        self.assertEqual(engine.pool.checkedout(), 0)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            async with provider_attempt({"input": ["三"]}):
                pass
        async with S() as db:
            rows = (await db.scalars(select(AiAllowance).filter_by(user_id=self.user.id))).all()
            self.assertEqual({r.lane for r in rows}, {"interactive", "background"})
            self.assertTrue(all(not r.leases and r.units > 0 for r in rows))

    async def test_provider_retries_charge_each_attempt_and_reset_next_day(self):
        import httpx
        requests = []
        def send(request):
            requests.append(request)
            return httpx.Response(503)
        client = httpx.AsyncClient
        def mock_client(**kwargs):
            return client(transport=httpx.MockTransport(send))
        with (ai_account(self.user.id), patch.object(cfg, "AI_BACKGROUND_DAILY_UNITS", 1200),
              patch.object(ai.httpx, "AsyncClient", mock_client),
              patch.object(ai.asyncio, "sleep", AsyncMock())):
            with self.assertRaises(HTTPException) as budget:
                async for _ in ai._stream_deepseek({"messages": [], "max_tokens": 512}):
                    self.fail("unexpected stream content")
            self.assertEqual(budget.exception.status_code, 429)
            self.assertEqual(len(requests), 2)
            async with S.begin() as db:
                row = await db.get(AiAllowance, (self.user.id, "background"))
                row.day -= 1
            async with provider_attempt({"messages": [], "max_tokens": 1000}):
                pass

    async def test_chat_disconnect_releases_lease_under_anyio_cancellation(self):
        from app.routers.agent import _ChatStreamResponse
        from app.services.run_service import RunService
        entered = asyncio.Event()

        async def streaming():
            async with provider_attempt({"messages": [], "max_tokens": 512}):
                entered.set()
                await asyncio.Event().wait()
                yield "never sent"

        async def disconnect():
            await entered.wait()
            return {"type": "http.disconnect"}

        with (ai_account(self.user.id, "interactive"), patch.object(cfg, "AI_INTERACTIVE_CONCURRENCY", 1),
              patch.object(RunService, "cancel", AsyncMock())):
            response = _ChatStreamResponse(streaming(), user_id=self.user.id, run_id="synthetic")
            await asyncio.wait_for(response({"type": "http"}, disconnect, AsyncMock()), 5)
            async with S() as db:
                row = await db.get(AiAllowance, (self.user.id, "interactive"))
                self.assertEqual(len(row.leases), 0)
                self.assertGreater(row.units, 0)
            async with provider_attempt({"input": ["retry"]}):
                pass

    async def test_locked_allowance_wait_is_bounded_and_does_not_charge(self):
        from app.services import ai_budget

        key = (self.user.id, "interactive")
        with ai_account(*key):
            async with provider_attempt({"input": ["first"]}):
                pass
            async with S.begin() as blocker:
                before = await blocker.get(AiAllowance, key, with_for_update=True)
                units = before.units
                with (patch.object(ai_budget, "LEASE_DB_TIMEOUT", 0.2),
                      self.assertRaises(HTTPException) as busy):
                    async with asyncio.timeout(2), provider_attempt({"input": ["blocked"]}):
                        self.fail("locked request started")
                self.assertEqual(busy.exception.status_code, 503)
            async with S() as db:
                row = await db.get(AiAllowance, key)
                self.assertEqual((row.units, row.leases), (units, {}))
            async with provider_attempt({"input": ["retry"]}):
                pass
