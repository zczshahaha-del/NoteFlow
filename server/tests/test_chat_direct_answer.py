"""Exercise planning, the read-only graph and the actual provider request, offline."""
import json
import unittest
from unittest.mock import AsyncMock, patch

from app.agent.langgraph_readonly import (
    ReadonlyGraphDependencies, invoke_readonly_graph, new_readonly_state,
)
from app.config import cfg
from app.services.ai_cache import ai_cache_key
from app.services.turn_planner import TurnPlan, plan_from_llm_payload, plan_turn_smart


class DirectAnswerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bodies = []
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "offline"))
        self.enterContext(patch.object(cfg, "DEEPSEEK_MODEL", "deepseek-flash"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", False))

        async def stream(body):
            self.bodies.append(body)
            yield {"choices": [{"delta": {"content": "一"}}]}
            yield {"choices": [{"delta": {"content": "二"}}]}

        self.enterContext(patch("app.services.ai._stream_deepseek", stream))
        self.output = {"primary_intent": "general_chat", "confidence": 0.97, "direct_answer": True}

    async def answer(self, plan, mode="chat", page=None):
        async def notes(_):
            return {"context_text": "合成笔记", "sources": [{"noteId": "n", "noteTitle": "测试"}]}

        state = new_readonly_state(
            user_id="test", mode=mode, question="简单解释降雨", page_state=page,
            turn_plan=plan.model_dump(mode="json"), memory_enabled=False,
        )
        before = len(self.bodies)
        result = await invoke_readonly_graph(state, dependencies=ReadonlyGraphDependencies(rag_search=notes))
        self.assertEqual(result["answer"], "一二")
        self.assertEqual(len(self.bodies), before + 1)
        return self.bodies[-1]

    async def test_one_planning_call_then_direct_answer_without_cache_collision(self):
        completion = AsyncMock(return_value=json.dumps(self.output))
        with patch("app.services.turn_planner.complete_chat", completion):
            plan = await plan_turn_smart(question="简单解释降雨", mode="chat")
        completion.assert_awaited_once()
        self.assertNotIn("thinking", completion.await_args.kwargs)
        self.assertIn("direct_answer", completion.await_args.args[0][0]["content"])
        direct = await self.answer(plan)
        self.assertEqual(direct["thinking"], {"type": "disabled"})
        self.assertIn("分段数量", direct["messages"][0]["content"])
        regular = await self.answer(plan.model_copy(update={"direct_answer": False}))
        self.assertNotIn("thinking", regular)
        self.assertEqual({**regular, "thinking": direct["thinking"]}, direct)
        self.assertNotEqual(ai_cache_key("stream-chat", regular), ai_cache_key("stream-chat", direct))

    async def test_missing_malformed_and_uncertain_plans_keep_provider_default(self):
        self.assertNotIn("thinking", await self.answer(TurnPlan.model_validate({"confidence": 0.97})))
        for change in ({"direct_answer": "true"}, {"direct_answer": 1}, {"direct_answer": None},
                       {"confidence": 0.65}, {"context_sources": ["user_memory"]},
                       {"intent_parameters": {"requires_personal_data": True}}):
            with self.subTest(change=change):
                plan = plan_from_llm_payload({**self.output, **change}, mode="chat")
                self.assertNotIn("thinking", await self.answer(plan))
        for source in ("repaired", "resume"):
            plan = plan_from_llm_payload(self.output, mode="chat", source=source)
            self.assertNotIn("thinking", await self.answer(plan))

    def test_tools_and_clarifications_keep_original_checkpoint_shape(self):
        for intent in ("note_create", "note_edit", "draft_revise", "memory", "unknown"):
            with self.subTest(intent=intent):
                plan = plan_from_llm_payload({**self.output, "primary_intent": intent}, mode="chat")
                self.assertNotIn("direct_answer", plan.model_dump(mode="json"))

    async def test_bound_notes_search_and_other_models_keep_provider_default(self):
        plan = plan_from_llm_payload(self.output, mode="chat")
        self.assertNotIn("thinking", await self.answer(plan, mode="ask_notes"))
        selection = {"currentNoteId": "n", "contextScope": "selection", "selectedText": "摘录"}
        self.assertNotIn("thinking", await self.answer(plan, page=selection))
        search = await plan_turn_smart(question="检索我的笔记", mode="ask_notes")
        strict = await self.answer(search, mode="ask_notes")
        self.assertNotIn("thinking", strict)
        self.assertIn("Answer only from the provided", strict["messages"][0]["content"])
        with_note = plan_from_llm_payload({**self.output, "context_sources": ["current_note"]}, mode="chat")
        self.assertNotIn("thinking", await self.answer(with_note, page={"currentNoteId": "n"}))
        with patch.object(cfg, "DEEPSEEK_MODEL", "deepseek-v4-pro"):
            self.assertNotIn("thinking", await self.answer(plan))


if __name__ == "__main__":
    unittest.main()
