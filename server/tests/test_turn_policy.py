"""Offline contract replays. No requests to a provider or use of personal data."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from app.schemas.agent import AgentChatPayload
from app.services.agent_turn import _context_plan_from_turn_plan
from app.services.turn_planner import ContextSource, PlannerFailure, plan_turn_smart
from app.services.turn_policy import AnswerTerminal, permits_learning, turn_permissions

ROOT = Path(__file__).resolve().parents[2]


class TurnPolicyTest(unittest.IsolatedAsyncioTestCase):
    async def test_sanitized_scenarios(self):
        samples = json.loads((ROOT / "quality/eval/turn_cases.json").read_text())["cases"]
        self.assertEqual(len(samples), len(set(row["id"] for row in samples)))
        for case in samples:
            with self.subTest(case=case["id"]):
                payload = AgentChatPayload(**{k: case[k] for k in
                    ("mode", "memoryEnabled", "question", "retryAnswerOnly") if k in case})
                proposal = json.dumps({"confidence": 0.95, **case.get("proposal", {})}, ensure_ascii=False)
                replies = {"repair": ["{", proposal], "timeout": [TimeoutError()]}.get(case.get("fault"), [proposal])
                with patch("app.services.turn_planner.complete_chat", side_effect=replies) as provider:
                    try:
                        plan = await plan_turn_smart(question=payload.question, mode=payload.mode,
                                                     page_state=case.get("page", {}))
                    except PlannerFailure:
                        self.assertEqual(case["route"], "failed")
                        self.assertEqual(provider.await_count, 1)
                        continue
                if payload.mode == "ask_notes":
                    provider.assert_not_awaited()
                else:
                    self.assertIn(payload.question, provider.await_args_list[0].args[0][-1]["content"])
                    self.assertEqual(provider.await_count, len(replies))
                if case["route"] == "clarify":
                    self.assertEqual(plan.result.value, "clarify")
                    self.assertIn(case["missing"], plan.missing_fields)
                    continue
                self.assertEqual(plan.result.value, "execute")
                if "source" in case:
                    self.assertEqual([s.value for s in plan.context_sources], [case["source"]])
                intent = _context_plan_from_turn_plan(plan).primary_intent
                policy = turn_permissions(payload, intent, knowledge_scope=ContextSource.KNOWLEDGE_BASE in plan.context_sources)
                self.assertEqual("blocked" if policy.blocked_retry else intent, case["route"])
                self.assertEqual(policy.request_memory, case["memory"])
                if payload.retryAnswerOnly:
                    self.assertFalse(permits_learning(memory_enabled=policy.request_memory,
                                                      retry=True, status="completed", answer="重试"))

    def test_read_only_terminal_is_unique_and_follows_text(self):
        for events, text, expected in [
            ([], "半段", "failed"), (["completed"], " ", "failed"), (["completed"], "完整", "completed"),
            (["cancelled"], "半段", "cancelled"), (["failed"], "半段", "failed"),
            (["completed", "completed"], "半段", "failed"), (["failed", "completed"], "半段", "failed"),
        ]:
            with self.subTest(events=events, text=text):
                terminal = AnswerTerminal()
                for status in events:
                    self.assertFalse(terminal.accept("agent_done", {"status": status}))
                self.assertEqual(terminal.status(text), expected)
                self.assertEqual(permits_learning(memory_enabled=True, retry=False,
                    status=terminal.status(text), answer=text), expected == "completed")
