"""Check the actual outbound bodies. No production accounts, API calls or Docker."""
from __future__ import annotations

import json
import runpy
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from app.config import cfg
from app.memory.extraction import extract_memory_candidates_llm
from app.memory.resolution import resolve
from app.services import ai, draft_worker, note_edit
from app.services.ai_cache import ai_cache_key
from app.services.prompts import NoteGenerateRequest
from app.services.turn_planner import plan_turn_smart


class AIThinkingModeTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "offline"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", False))
        self.requests = []
        self.answers = []
        client = httpx.AsyncClient
        transport = httpx.MockTransport(self.respond)
        self.enterContext(patch.object(ai.httpx, "AsyncClient",
                                       lambda **kw: client(transport=transport, **kw)))

    def respond(self, request):
        body = json.loads(request.content)
        self.requests.append(body)
        if body["stream"]:
            chunk = {"choices": [{"delta": {"content": "回答"}, "finish_reason": "stop"}]}
            return httpx.Response(200, text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n")
        message = {"content": self.answers.pop(0)}
        return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": message}]})

    def assert_disabled(self, count):
        self.assertEqual(len(self.requests), count)
        for body in self.requests:
            self.assertEqual(body.get("thinking"), {"type": "disabled"})
            self.assertNotIn("reasoning_effort", body)

    async def test_all_chat_models_note_edit_and_generation(self):
        for model in ("deepseek-flash", "deepseek-v4-pro"):
            with patch.object(cfg, "DEEPSEEK_MODEL", model):
                chunks = [c async for c in ai.stream_chat(ai.ChatRequest(question="复杂分析"))]
                self.assertEqual(ai._delta_text(chunks[0]), "回答")
                self.assertEqual(self.requests[-1]["model"], model)
        self.assertEqual(await note_edit._call_ai("编辑合成文本"), "回答")
        note = NoteGenerateRequest(mode="outline", topic="科普")
        self.assertTrue([c async for c in ai.stream_note_generate(note)])
        self.assert_disabled(4)

    async def test_plan_repair_memory_and_background_draft(self):
        self.answers = [
            "invalid", '{"primary_intent":"general_chat","confidence":0.95}',
            "invalid", '{"candidates":[]}', '{"changes":[]}', "草稿",
        ]
        plan = await plan_turn_smart(question="推导条件概率", mode="chat")
        self.assertEqual(plan.source, "repaired")
        self.assertNotIn("direct_answer", self.requests[0]["messages"][0]["content"])
        self.assertEqual(await extract_memory_candidates_llm("合成消息"), [])
        self.assertEqual(await resolve("合成消息", [], [], "保留长期偏好"), [])
        draft = await draft_worker._complete_with_retry(
            [{"role": "user", "content": "写作"}], max_tokens=900, temperature=0.4, link=None, action="draft",
        )
        self.assertEqual(draft, "草稿")
        self.assert_disabled(6)
        for body in self.requests[:-1]:
            self.assertEqual(body["response_format"], {"type": "json_object"})

    def test_cache_does_not_reuse_old_default_thinking_requests(self):
        for stream in (False, True):
            body = ai._completion_body(messages=[], stream=stream, max_tokens=1200, temperature=0.3)
            old = {k: v for k, v in body.items() if k != "thinking"}
            name = ai.CHAT_STREAM_CACHE if stream else ai.COMPLETION_CACHE
            self.assertNotEqual(ai_cache_key(name, old), ai_cache_key(name, body))

    def test_local_hindsight_launcher_uses_the_same_policy(self):
        script = Path(__file__).resolve().parents[2] / "scripts/start-hindsight.py"
        captured = []

        def docker(args, **_kwargs):
            if args[1] == "create":
                env = Path(args[args.index("--env-file") + 1]).read_text().splitlines()
                captured.extend(line.partition("=")[2] for line in env
                                if line.startswith("HINDSIGHT_API_LLM_EXTRA_BODY="))
            return SimpleNamespace(stdout="test-container")

        with patch.object(cfg, "EMBEDDING_API_KEY", "offline"), patch("subprocess.run", side_effect=docker):
            runpy.run_path(str(script))["main"]()
        self.assertEqual([json.loads(value) for value in captured], [{"thinking": {"type": "disabled"}}])


if __name__ == "__main__":
    unittest.main()
