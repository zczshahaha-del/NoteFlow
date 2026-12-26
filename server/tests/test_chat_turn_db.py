"""Real turn orchestration, read-only graph and PostgreSQL, no external providers."""
import json
import os
import unittest
from contextlib import nullcontext
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from sqlalchemy import delete, select

from app.config import cfg
from app.database import AsyncSessionLocal, engine
from app.deps import CurrentUser
from app.memory.resolution import conversation
from app.models.db import AgentRun, IntegrationOutbox, MemorySource, User
from app.schemas.agent import AgentChatPayload
from app.services import agent_turn
from app.services.turn_planner import TurnPlan
from app.services.user_settings import update_user_memory_enabled


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "needs isolated PostgreSQL")
class ChatTurnDB(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        uid = uuid4().hex
        self.user = CurrentUser(id=uid, email=uid+"@test.invalid", display_name="测试")
        async with AsyncSessionLocal.begin() as db:
            db.add(User(id=uid, email=self.user.email, display_name="测试"))
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "offline"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", False))
        self.enterContext(patch.object(cfg, "MEMORY_ENGINE", "hindsight"))
        self.enterContext(patch.object(agent_turn, "postgres_checkpointer", lambda: nullcontext()))
        self.enterContext(patch.object(agent_turn, "graph_waiting_for_clarification", AsyncMock(return_value=False)))
        self.planner = self.enterContext(patch.object(agent_turn, "invoke_turn_graph", AsyncMock()))
        self.recall = self.enterContext(patch("app.memory.agent.query_memories_for_agent", AsyncMock(return_value=("", []))))
        self.write = self.enterContext(patch.object(agent_turn, "_save_memory_from_question", AsyncMock(return_value=("保存", []))))
        self.requests = []
        self.body = 'data: {"choices":[{"delta":{"content":"好的"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

        def respond(request):
            self.requests.append(request)
            return httpx.Response(200, text=self.body, headers={"content-type": "text/event-stream"})

        self.client_type = client = httpx.AsyncClient
        self.enterContext(patch("app.services.ai.httpx.AsyncClient",
                                lambda **kwargs: client(transport=httpx.MockTransport(respond), **kwargs)))

    async def asyncTearDown(self):
        async with AsyncSessionLocal.begin() as db:
            from app.models.db import RagQueryLog
            await db.execute(delete(RagQueryLog).where(RagQueryLog.user_id == self.user.id))
            await db.execute(delete(IntegrationOutbox).where(IntegrationOutbox.user_id == self.user.id))
            await db.execute(delete(User).where(User.id == self.user.id))

    async def turn(self, question="我是硕士", *, intent="general_chat", **kwargs):
        scopes = ["knowledge_base"] if kwargs.get("mode") == "ask_notes" else ["user_memory"]
        plan = TurnPlan(primary_intent=intent, context_sources=scopes, confidence=1.0,
                        intent_parameters={"memory_action": "write"} if intent == "memory" else {})
        self.planner.return_value = {"turn_plan": plan.model_dump(mode="json"), "status": "ready"}
        response = await agent_turn.chat(AgentChatPayload(question=question, **kwargs), self.user)
        chunks = [chunk async for chunk in response.body_iterator]
        self.assertEqual(chunks[-1], "data: [DONE]\n\n")
        events = [json.loads(chunk[6:]) for chunk in chunks[:-1]]
        self.events = events
        start, = [e for e in events if e.get("type") == "agent_session"]
        async with AsyncSessionLocal() as db:
            self.run = await db.get(AgentRun, start["runId"])
            self.sources = list(await db.scalars(select(MemorySource).filter_by(user_id=self.user.id)))
            self.jobs = list(await db.scalars(select(IntegrationOutbox).filter_by(user_id=self.user.id)))
        return start

    async def test_follow_up_generation_requires_turn_and_account_permission(self):
        from app.memory.context import MemoryContextService
        from app.routers.ai import generate_note, NoteGeneratePayload

        for account, requested, expected in [(True, False, 0), (True, True, 1), (False, True, 0)]:
            async with AsyncSessionLocal.begin() as db:
                await update_user_memory_enabled(db, self.user.id, account)
            for mode in ("revise", "outline"):
                with self.subTest(mode=mode, account=account, requested=requested), patch.object(
                    MemoryContextService, "recall", AsyncMock(return_value=[])
                ) as recall:
                    await generate_note(NoteGeneratePayload(
                        mode=mode, topic="教案", markdown="原始正文", extraRequest="精简",
                        memoryEnabled=requested,
                    ), self.user)
                    self.assertEqual(recall.await_count, expected)

    async def test_single_turn_opt_out_prohibits_recall(self):
        start = await self.turn(memoryEnabled=False)
        self.assertEqual(self.run.status, "completed")
        self.recall.assert_not_awaited()
        self.assertIs(start["memoryEnabled"], False)

    async def test_single_turn_opt_out_prohibits_background_learning(self):
        await self.turn(memoryEnabled=False)
        self.assertEqual((len(self.sources), len(self.jobs)), (0, 0))

    async def test_explicit_save_cannot_override_opt_out(self):
        await self.turn("记住我喜欢水彩", intent="memory", memoryEnabled=False)
        self.write.assert_not_awaited()
        self.assertIn("关闭", self.run.output_text)
        self.assertEqual(len(self.jobs), 0)

    async def test_account_disable_wins_and_retries_do_not_teach(self):
        async with AsyncSessionLocal.begin() as db:
            await update_user_memory_enabled(db, self.user.id, False)
        await self.turn(memoryEnabled=True)
        self.recall.assert_not_awaited()
        async with AsyncSessionLocal.begin() as db:
            await update_user_memory_enabled(db, self.user.id, True)
        await self.turn(retryAnswerOnly=True, retryOfRunId=self.run.id, memoryEnabled=False)
        self.assertEqual((len(self.sources), len(self.jobs)), (0, 0))

    async def test_knowledge_scope_cannot_enable_memory(self):
        start = await self.turn(memoryEnabled=True, mode="ask_notes")
        self.assertIs(start["memoryEnabled"], False)
        self.recall.assert_not_awaited()
        self.assertEqual(len(self.jobs), 0)

    async def test_switching_off_while_answering_stops_learning(self):
        async def stream(_body):
            async with AsyncSessionLocal.begin() as db:
                await update_user_memory_enabled(db, self.user.id, False)
            yield {"choices": [{"delta": {"content": "好的"}, "finish_reason": "stop"}]}
        with patch("app.services.ai._stream_deepseek", stream):
            await self.turn()
        self.assertEqual(self.run.status, "completed")
        self.assertEqual((len(self.sources), len(self.jobs)), (0, 0))

    async def test_local_memory_history_uses_only_authorized_turns(self):
        from app.memory.chat_learning import memory_history_for_run

        with patch.object(cfg, "MEMORY_ENGINE", "local"):
            first = await self.turn("我喜欢青色", memoryEnabled=False)
            await self.turn("我是硕士", sessionId=first["sessionId"])
            await self.turn("我喜欢雨天", sessionId=first["sessionId"])
            history = await memory_history_for_run(self.user.id, self.run.id)
        self.assertEqual([row.text for row in history], ["我是硕士", "好的"])

    async def test_other_turns_cannot_use_opted_out_messages_as_evidence(self):
        first = await self.turn("我喜欢青色", memoryEnabled=False)
        normal = await self.turn(sessionId=first["sessionId"])
        await self.turn("我喜欢雪景", sessionId=first["sessionId"], memoryEnabled=False)
        source = next(s for s in self.sources if s.metadata_json["runId"] == normal["runId"])
        async with AsyncSessionLocal() as db:
            _, evidence, _ = await conversation(db, source, "我是硕士", None, set(), set())
        self.assertEqual([item["text"] for item in evidence], ["好的"])
        self.assertEqual((len(self.sources), len(self.jobs)), (1, 1))
        self.recall.assert_awaited_once()
        self.assertIs(normal["memoryEnabled"], True)

    async def test_partial_response_is_failed_not_learned_or_replayed(self):
        from app.services import ai_cache

        with patch.object(cfg, "AI_CACHE_ENABLED", True), patch.dict(ai_cache._memory_cache, {}, clear=True):
            full = self.body
            self.body = 'data: {"choices":[{"delta":{"content":"部分回答"}}]}\n\n'
            await self.turn()
            before = (self.run.status, self.run.output_text, len(self.sources), len(self.jobs))
            self.assertEqual(len(self.requests), 1)
            self.body = full
            await self.turn()
            self.assertEqual((before, len(self.requests)), (("failed", "部分回答", 0, 0), 2))
            self.assertEqual((self.run.status, self.run.output_text), ("completed", "好的"))
            self.assertEqual((len(self.sources), len(self.jobs)), (1, 1))

    async def test_missing_graph_terminal_event_does_not_commit_success(self):
        from app.agent.contracts import RuntimeEvent

        async def events(state, **kwargs):
            yield RuntimeEvent(type="agent_session", runId=state["run_id"], sessionId=state["session_id"])
            yield RuntimeEvent.from_wire({"choices": [{"delta": {"content": "半段"}}]})
        with patch.object(agent_turn, "stream_readonly_graph", events):
            await self.turn()
        self.assertEqual((self.run.status, len(self.jobs)), ("failed", 0))
        self.assertEqual(self.events[-1]["status"], "failed")

    async def test_answer_only_without_parent_never_becomes_evidence(self):
        from app.memory.chat_learning import memory_history_for_run
        with patch.object(cfg, "MEMORY_ENGINE", "local"):
            retry = await self.turn("重试的旧消息", retryAnswerOnly=True, memoryEnabled=True)
            self.assertEqual(self.run.status, "completed")
            self.assertEqual(len(self.jobs), 0)
            await self.turn("新问题", sessionId=retry["sessionId"])
            history = await memory_history_for_run(self.user.id, self.run.id)
        self.assertEqual([row.text for row in history], [])

    async def test_completed_without_text_cannot_learn(self):
        from app.agent.contracts import RuntimeEvent
        async def events(state, **kwargs):
            yield RuntimeEvent(type="agent_session", runId=state["run_id"], sessionId=state["session_id"])
            yield RuntimeEvent(type="agent_done", status="completed")
        with patch.object(agent_turn, "stream_readonly_graph", events):
            await self.turn()
        self.assertEqual((self.run.status, len(self.jobs)), ("failed", 0))
        self.assertEqual(self.events[-1]["status"], "failed")

    async def test_late_text_after_terminal_cannot_extend_or_authorize_answer(self):
        from app.agent.contracts import RuntimeEvent
        async def events(state, **kwargs):
            yield RuntimeEvent(type="agent_session", runId=state["run_id"], sessionId=state["session_id"])
            yield RuntimeEvent.from_wire({"choices": [{"delta": {"content": "半段"}}]})
            yield RuntimeEvent(type="agent_done", status="completed")
            yield RuntimeEvent.from_wire({"choices": [{"delta": {"content": "迟到"}}]})
        with patch.object(agent_turn, "stream_readonly_graph", events):
            await self.turn()
        self.assertEqual((self.run.status, self.run.output_text, len(self.jobs)), ("failed", "半段", 0))
        self.assertNotIn("迟到", json.dumps(self.events, ensure_ascii=False))
        self.assertEqual([e["status"] for e in self.events if e.get("type") == "agent_done"], ["failed"])

    async def session_api(self):
        from fastapi import FastAPI
        from app.routers import chat_sessions
        app = FastAPI()
        app.include_router(chat_sessions.router, prefix="/api")
        app.dependency_overrides[chat_sessions.get_current_user] = lambda: self.api_user
        self.api_user = self.user
        return await self.enterAsyncContext(self.client_type(
            transport=httpx.ASGITransport(app=app), base_url="http://test/api/chat-sessions/"))

    async def test_archive_then_purge_clears_only_this_session(self):
        from app.models.db import ChatMessage, ChatSession, Note
        first = await self.turn()
        sid = first["sessionId"]
        source, = self.sources
        job, = self.jobs
        other = await self.turn("另一独立对话")
        api = await self.session_api()
        note = uuid4().hex
        async with AsyncSessionLocal.begin() as db:
            db.add(Note(id=note, user_id=self.user.id, title="独立笔记", content="原文"))
            from sqlalchemy import text
            if await db.scalar(text("SELECT to_regclass('checkpoints') IS NOT NULL")):
                for thread in (sid, "turn-plan:"+sid):
                    await db.execute(text("INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, checkpoint, metadata) "
                        "VALUES (:sid,'','probe','{}','{}')"), {"sid":thread})
        self.assertEqual((await api.delete(sid)).status_code, 200)
        self.assertEqual((await api.get(f"{sid}/messages")).status_code, 404)
        async with AsyncSessionLocal() as db:
            self.assertEqual(len((await db.scalars(select(ChatMessage).filter_by(session_id=sid))).all()), 2)
            self.assertIn("我是硕士", str((await db.get(IntegrationOutbox, job.id)).payload))
        url = f"{sid}/deletion-preview"
        preview = await api.get(url)
        self.assertEqual(preview.status_code, 200, preview.text)
        data = preview.json()
        self.assertEqual((data["messages"], data["runs"], data["sources"]), (2,1,1))
        self.assertNotIn("我是硕士", preview.text)
        self.assertIn(sid, [s["id"] for s in (await api.get("http://test/api/chat-sessions?archived=true")).json()["sessions"]])
        proof = {"confirmation": data["confirmation"]}
        self.api_user = CurrentUser(id=uuid4().hex, email="other@test.invalid", display_name="other")
        self.assertEqual((await api.get(url)).status_code, 404)
        self.assertEqual((await api.post(f"{sid}/purge", json=proof)).status_code, 404)
        self.api_user = self.user
        ok = await api.post(f"{sid}/purge", json=proof)
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertEqual((await api.post(f"{sid}/purge", json=proof)).status_code, 404)
        async with AsyncSessionLocal() as db:
            self.assertIsNone(await db.get(ChatSession, sid))
            if await db.scalar(text("SELECT to_regclass('checkpoints') IS NOT NULL")):
                self.assertEqual(data["graphRows"], 2)
                self.assertFalse(await db.scalar(text("SELECT count(*) FROM checkpoints WHERE thread_id IN (:sid,:plan)"),
                                                {"sid":sid, "plan":"turn-plan:"+sid}))
            self.assertIsNone(await db.get(AgentRun, first["runId"]))
            self.assertIsNone(await db.scalar(select(ChatMessage).filter_by(session_id=sid)))
            self.assertIsNone(await db.get(IntegrationOutbox, job.id))
            self.assertEqual((await db.get(MemorySource, source.id)).status, "deleted")
            self.assertIsNotNone(await db.get(ChatSession, other["sessionId"]))
            self.assertEqual((await db.get(Note, note)).content,"原文")
            self.assertIsNotNone(await db.scalar(select(IntegrationOutbox).filter_by(
                user_id=self.user.id, topic="memory.retain.requested")))

    async def test_purge_preview_stale_and_worker_compensation(self):
        from app.services.outbox import dispatch_outbox
        sid = (await self.turn())["sessionId"]
        api = await self.session_api()
        preview = await api.get(f"{sid}/deletion-preview")
        self.assertEqual(preview.status_code, 200)
        old = {"confirmation": preview.json()["confirmation"]}
        child, edited = uuid4().hex, uuid4().hex
        async with AsyncSessionLocal.begin() as db:
            db.add(MemorySource(id=edited, user_id=self.user.id, source_key=edited, status="stored",
                metadata_json={"turn":self.sources[0].id, "manuallyEdited":True,
                    "claim":{"content":"独立修改"}, "evidence":"旧原文"}))
            db.add(MemorySource(id=child, user_id=self.user.id, source_key=child, status="stored",
                engine_document_id="test-doc", metadata_json={"turn":self.sources[0].id,
                "claim":{"content":"应清除"}, "evidence":"正文"}))
        self.assertEqual((await api.post(f"{sid}/purge", json=old)).status_code, 409)
        data = (await api.get(f"{sid}/deletion-preview")).json()
        self.assertEqual(data["external"], 1)
        proof = {"confirmation":data["confirmation"]}
        async with AsyncSessionLocal.begin() as db:
            (await db.get(AgentRun, self.run.id)).status = "running"
        self.assertEqual((await api.post(f"{sid}/purge", json=proof)).status_code, 409)
        async with AsyncSessionLocal.begin() as db:
            (await db.get(AgentRun, self.run.id)).status = "completed"
        proof = {"confirmation": (await api.get(f"{sid}/deletion-preview")).json()["confirmation"]}
        with patch("app.repositories.outbox.OutboxRepository.enqueue", side_effect=RuntimeError("rollback")):
            with self.assertRaisesRegex(RuntimeError, "rollback"):
                await api.post(f"{sid}/purge", json=proof)
        async with AsyncSessionLocal() as db:
            self.assertIsNotNone(await db.get(AgentRun, self.run.id))
            self.assertEqual((await db.get(MemorySource, child)).status, "stored")
            self.assertIsNotNone(await db.get(IntegrationOutbox, self.jobs[0].id))
        self.assertEqual((await api.post(f"{sid}/purge", json=proof)).status_code, 200)
        provider = AsyncMock()
        provider.delete_source.side_effect = [TimeoutError(), None]
        with patch("app.providers.memory_registry.configured_engine", return_value=provider):
            async with AsyncSessionLocal() as db:
                kept = await db.get(MemorySource, edited)
                self.assertEqual(kept.status, "stored")
                self.assertIn("独立修改", str(kept.metadata_json))
                self.assertNotIn("旧原文", str(kept.metadata_json))
                row = await db.get(MemorySource, child)
                self.assertEqual(row.status, "deleted")
                self.assertNotIn("正文", str(row.metadata_json))
                job = await db.scalar(select(IntegrationOutbox).filter_by(user_id=self.user.id,
                    topic="memory.source.delete", aggregate_id=child))
                with self.assertRaises(TimeoutError):
                    await dispatch_outbox(db, job)
                await db.rollback()
            async with AsyncSessionLocal() as db:
                job = await db.scalar(select(IntegrationOutbox).filter_by(user_id=self.user.id,
                    topic="memory.source.delete", aggregate_id=child))
                await dispatch_outbox(db, job)
                provider.delete_source.assert_awaited_with(self.user.id, "test-doc")

    async def test_private_request_does_not_store_shared_text(self):
        from app.observability.context import trace_scope
        from app.services.ai_cache import ai_cache_key, get_cached_ai_text, set_cached_ai_text
        with patch.object(cfg, "AI_CACHE_ENABLED", True), trace_scope(request_id="private"):
            key = ai_cache_key("test", {"id":self.user.id})
            await set_cached_ai_text(key, "私人回复")
            self.assertIsNone(await get_cached_ai_text(key))

    async def test_retrieval_log_omits_original_question(self):
        from app.models.db import RagQueryLog
        from app.rag.service import configured_rag_service, RagRequest
        await configured_rag_service().retrieve(RagRequest(self.user.id, "私人问题"))
        async with AsyncSessionLocal.begin() as db:
            log = await db.scalar(select(RagQueryLog).filter_by(user_id=self.user.id))
            self.assertIsNone(log.query_preview)
            self.assertNotIn("私人问题", str(log.metrics))

    async def test_partial_library_answer_keeps_citation_and_warning_in_history(self):
        from app.routers import notes
        from app.services import index_worker
        self.enterContext(patch.multiple(cfg, EMBEDDING_PROVIDER="none", EMBEDDING_API_KEY="",
                                         RAG_RERANK_ENABLED=False, RAG_VECTOR_ENABLED=False, RAG_BM25_ENABLED=True))
        await notes.create_note(notes.NotePayload(title="第一篇", content="HAZEL402 甲"), self.user)
        for _ in range(30):
            if not await index_worker._claim_and_run_one():
                break
        await notes.create_note(notes.NotePayload(title="第二篇", content="HAZEL402 乙"), self.user)
        api = await self.session_api()
        start = await self.turn("汇总所有关于 HAZEL402 的笔记", mode="ask_notes")
        event, = (e for e in self.events if e.get("type") == "context")
        history = (await api.get(start["sessionId"]+"/messages")).json()["messages"]
        for row in (event, history[-1]):
            self.assertEqual(row["retrievalStatus"], "degraded")
            self.assertIn("index_pending", row["retrievalReasons"])
            self.assertEqual(len(row["sources"]), 1)

    async def test_first_question_and_updated_note_until_index_ready(self):
        from app.routers import notes
        from app.services import index_worker

        async def drain():
            for _ in range(30):
                if not await index_worker._claim_and_run_one():
                    return
            self.fail("index jobs stalled")

        async def ask(term):
            start = await self.turn(term, mode="ask_notes")
            event, = (e for e in self.events if e.get("type") == "context")
            history = (await api.get(start["sessionId"]+"/messages")).json()["messages"]
            return self.run.output_text, event, history[-1]

        self.enterContext(patch.multiple(cfg, EMBEDDING_PROVIDER="none", EMBEDDING_API_KEY="",
                                         RAG_RERANK_ENABLED=False, RAG_VECTOR_ENABLED=False, RAG_BM25_ENABLED=True))
        api = await self.session_api()
        note_id = uuid4().hex
        await notes.create_note(notes.NotePayload(id=note_id, title="采购", content="商品 MARIGOLD783"), self.user)
        before, event, history = await ask("MARIGOLD783")
        await drain()
        _, ready, _ = await ask("MARIGOLD783")
        self.assertEqual(len(ready.get("sources", [])), 1)
        self.assertIn("索引", before)
        self.assertNotIn("没有找到", before)
        self.assertEqual((event["retrievalStatus"], history["retrievalStatus"]), ("index_pending",)*2)
        self.assertEqual(ready["retrievalStatus"], "matched")
        self.assertEqual(len(self.requests), 1)
        await notes.update_note(note_id, notes.NoteUpdatePayload(content="商品 PIONEER318", expectedContentHash=notes._content_hash("商品 MARIGOLD783")), self.user)
        answer, updated, _ = await ask("PIONEER318")
        self.assertIn("索引", answer)
        self.assertEqual(updated["retrievalStatus"], "index_pending")
        self.assertEqual(updated.get("sources"), [])
        miss, unrelated, _ = await ask("CITRON410")
        self.assertEqual(unrelated["retrievalStatus"], "no_match")
        self.assertIn("没有找到", miss)
        await drain()
        _, refreshed, _ = await ask("PIONEER318")
        self.assertEqual(refreshed["retrievalStatus"], "matched")
        self.assertEqual(len(self.requests), 2)

    async def test_timeout_is_not_a_negative_answer(self):
        self.enterContext(patch.multiple(cfg, RAG_BM25_ENABLED=False, RAG_VECTOR_ENABLED=True))
        self.enterContext(patch("app.rag.pipeline.retrieval.vector_retrieve", side_effect=TimeoutError))
        self.enterContext(patch("app.rag.pipeline.retrieval.title_retrieve", side_effect=RuntimeError("offline")))
        start = await self.turn("CITRON410", mode="ask_notes")
        self.assertNotIn("没有找到", self.run.output_text)
        self.assertIn("重试", self.run.output_text)
        event, = [e for e in self.events if e.get("type") == "context"]
        self.assertEqual(event["retrievalStatus"], "degraded")
        self.assertCountEqual(event["retrievalReasons"], ["vector_timeout", "title_failed"])
        history = (await (await self.session_api()).get(start["sessionId"]+"/messages")).json()["messages"]
        self.assertEqual(history[-1]["retrievalReasons"],event["retrievalReasons"])
        self.assertFalse(self.requests)
