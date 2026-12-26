"""Exercise planning, the read-only graph and the actual provider request, offline."""
import json
import unittest
from unittest.mock import AsyncMock, patch

from app.agent.langgraph_readonly import (
    ReadonlyGraphDependencies, invoke_readonly_graph, new_readonly_state,
)
from app.config import cfg
from app.services.turn_planner import TurnPlan, plan_from_llm_payload, plan_turn_smart


class ChatAnswerPolicyTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.bodies = []
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "offline"))
        self.enterContext(patch.object(cfg, "DEEPSEEK_MODEL", "deepseek-flash"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", False))

        async def stream(body):
            self.bodies.append(body)
            yield {"choices": [{"delta": {"content": "一"}}]}
            yield {"choices": [{"delta": {"content": "二"}, "finish_reason": "stop"}]}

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

    async def test_one_planning_call_and_one_answer_without_complexity_hint(self):
        completion = AsyncMock(return_value=json.dumps(self.output))
        with patch("app.services.turn_planner.complete_chat", completion):
            plan = await plan_turn_smart(question="简单解释降雨", mode="chat")
        completion.assert_awaited_once()
        self.assertNotIn("direct_answer", completion.await_args.args[0][0]["content"])
        direct = await self.answer(plan)
        self.assertEqual(direct["thinking"], {"type": "disabled"})
        self.assertIn("分段数量", direct["messages"][0]["content"])

    async def test_legacy_hint_is_ignored_for_both_values_and_never_reserialized(self):
        for hint in (False, True):
            with self.subTest(hint=hint):
                saved = TurnPlan.model_validate({**self.output, "direct_answer": hint})
                self.assertNotIn("direct_answer", saved.model_dump(mode="json"))
                self.assertEqual((await self.answer(saved))["thinking"], {"type": "disabled"})

    def test_tools_and_clarifications_keep_original_checkpoint_shape(self):
        for intent in ("note_create", "note_edit", "draft_revise", "memory", "unknown"):
            with self.subTest(intent=intent):
                plan = plan_from_llm_payload({**self.output, "primary_intent": intent}, mode="chat")
                self.assertNotIn("direct_answer", plan.model_dump(mode="json"))

    async def test_notes_search_and_other_models_also_disable_thinking(self):
        plan = plan_from_llm_payload(self.output, mode="chat")
        self.assertEqual((await self.answer(plan, mode="ask_notes"))["thinking"], {"type": "disabled"})
        selection = {"currentNoteId": "n", "contextScope": "selection", "selectedText": "摘录"}
        self.assertEqual((await self.answer(plan, page=selection))["thinking"], {"type": "disabled"})
        search = await plan_turn_smart(question="检索我的笔记", mode="ask_notes")
        strict = await self.answer(search, mode="ask_notes")
        self.assertEqual(strict["thinking"], {"type": "disabled"})
        self.assertIn("Answer only from the provided", strict["messages"][0]["content"])
        with_note = plan_from_llm_payload({**self.output, "context_sources": ["current_note"]}, mode="chat")
        self.assertEqual((await self.answer(with_note, page={"currentNoteId": "n"}))["thinking"], {"type": "disabled"})
        with patch.object(cfg, "DEEPSEEK_MODEL", "deepseek-v4-pro"):
            self.assertEqual((await self.answer(plan))["thinking"], {"type": "disabled"})


if __name__ == "__main__":
    unittest.main()
