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

        client = httpx.AsyncClient
        self.enterContext(patch("app.services.ai.httpx.AsyncClient",
                                lambda **kwargs: client(transport=httpx.MockTransport(respond), **kwargs)))

    async def asyncTearDown(self):
        async with AsyncSessionLocal.begin() as db:
            await db.execute(delete(IntegrationOutbox).where(IntegrationOutbox.user_id == self.user.id))
            await db.execute(delete(User).where(User.id == self.user.id))

    async def turn(self, question="我是硕士", *, intent="general_chat", **kwargs):
        plan = TurnPlan(primary_intent=intent, context_sources=["user_memory"], confidence=1.0,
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
