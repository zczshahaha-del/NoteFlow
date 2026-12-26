"""Check the provider wire format, stream lifecycle and both streaming caches."""
import asyncio
from contextlib import aclosing
import json
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from app import database
from app.config import cfg
from app.routers import ai as routes
from app.services import ai, ai_cache
from app.services.prompts import NoteGenerateRequest


def frame(text="", reason=None):
    return "data: " + json.dumps({"choices": [{"delta": {"content": text}, "finish_reason": reason}]}) + "\n\n"


DONE = "data: [DONE]\n\n"
TEXT = frame("半段")
STOP = frame(reason="stop")


class StreamCompletionTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.enterContext(patch.object(cfg, "DEEPSEEK_API_KEY", "test"))
        self.enterContext(patch.object(cfg, "AI_CACHE_ENABLED", True))
        self.enterContext(patch.object(cfg, "AI_CACHE_TTL_SECONDS", 60))
        self.enterContext(patch.object(database, "redis_client", None))
        self.enterContext(patch.dict(ai_cache._memory_cache, {}, clear=True))
        self.calls = 0
        self.response = ""
        self.status = 200
        client = httpx.AsyncClient
        self.enterContext(patch.object(ai.httpx, "AsyncClient",
                                       lambda **kw: client(transport=httpx.MockTransport(self.respond), **kw)))

    def respond(self, request):
        self.calls += 1
        self.last_body = json.loads(request.content)
        response = httpx.Response(self.status, text=self.response, headers={"content-type": "text/event-stream"})
        self.status = 200
        return response

    async def collect(self, note=False):
        stream = (ai.stream_note_generate(NoteGenerateRequest(topic="知识")) if note else
                  ai.stream_chat(ai.ChatRequest(question="知识")))
        async with aclosing(stream):
            return [chunk async for chunk in stream]

    async def test_provider_error_never_includes_response_body(self):
        for stream in (False, True):
            with self.subTest(stream=stream):
                self.response = "PRIVATE_MODEL_ECHO"
                self.status = 400
                with self.assertRaises(ValueError) as error:
                    if stream:
                        await self.collect()
                    else:
                        await ai.complete_chat([{"role": "user", "content": "test"}])
                self.assertNotIn(self.response, str(error.exception))

    async def test_non_streaming_only_caches_complete_text(self):
        messages = [{"role": "user", "content": "章节"}]
        valid = {"finish_reason": "stop", "message": {"content": "完成"}}
        for choices in ([], [valid, valid], [{"message": {"content": "缺少终态"}}],
                        [dict(valid, finish_reason="length")], [dict(valid, finish_reason="content_filter")],
                        [dict(valid, message={"content": " "})], [dict(valid, message={"content": ["片段"]})],
                        [dict(valid, message={"content": "半句", "refusal": "无法完成"})],
                        [dict(valid, message={"content": "半句", "tool_calls": [{}]})], [None]):
            with self.subTest(choices=choices):
                self.response = json.dumps({"choices": choices})
                with self.assertRaises(ai.IncompleteStream):
                    await ai.complete_chat(messages)
                self.assertFalse(ai_cache._memory_cache)
        for body in ("{", "null", json.dumps({"choices": [valid], "error": "未完成"})):
            self.response = body
            with self.assertRaises(ai.IncompleteStream):
                await ai.complete_chat(messages)
            self.assertFalse(ai_cache._memory_cache)
        await ai_cache.set_cached_ai_text(ai_cache.ai_cache_key("complete-chat", self.last_body), "旧半句")
        self.response = json.dumps({"choices": [valid]})
        count = self.calls
        self.assertEqual(await ai.complete_chat(messages), "完成")
        self.assertEqual(await ai.complete_chat(messages), "完成")
        self.assertEqual(self.calls, count + 1)

    async def test_invalid_or_incomplete_wires_are_never_cached(self):
        for note in (False, True):
            for body in (TEXT, TEXT+STOP, TEXT+DONE, STOP+DONE, TEXT+frame(reason="length")+DONE,
                         TEXT+frame(reason="content_filter")+DONE, TEXT+STOP+TEXT+DONE,
                         TEXT+'data: malformed\n\n'+STOP+DONE,
                         TEXT+'data: {"error":{"message":"PRIVATE"}}\n\n'+STOP+DONE):
                with self.subTest(note=note, end=body[-65:]):
                    self.response = body
                    with self.assertRaises(ValueError) as raised:
                        await self.collect(note)
                    self.assertNotIn("PRIVATE", str(raised.exception))
                    self.assertFalse(ai_cache._memory_cache)

    async def test_empty_data_and_comments_do_not_end_an_answer(self):
        self.response = ": ping\n\n" + TEXT + "data: \n\n" + frame("后半段") + STOP + DONE
        for note in (False, True):
            full = await self.collect(note)
            self.assertEqual("".join(map(ai._delta_text, full)), "半段后半段")
            replay = await self.collect(note)
            self.assertEqual(ai._delta_text(replay[0]), "半段后半段")
            self.assertTrue(replay[0]["cached"])
            self.assertEqual(replay[-1]["choices"][0]["finish_reason"], "stop")
        self.assertEqual(self.calls, 2)

    async def test_legacy_cache_cannot_replay_an_unverified_prefix(self):
        for note, legacy in ((False, "stream-chat"), (True, "stream-note")):
            self.response = TEXT
            with self.assertRaises(ai.IncompleteStream):
                await self.collect(note)
            await ai_cache.set_cached_ai_text(ai_cache.ai_cache_key(legacy, self.last_body), "半段")
            self.response = frame("新回答") + STOP + DONE
            answer = await self.collect(note)
            self.assertEqual(ai._delta_text(answer[0]), "新回答")
        self.assertEqual(self.calls, 4)

    async def test_cancel_after_first_token_does_not_publish(self):
        self.response = TEXT + STOP + DONE
        for stream in (ai.stream_chat(ai.ChatRequest(question="知识")),
                       ai.stream_note_generate(NoteGenerateRequest(topic="知识"))):
            async with aclosing(stream):
                self.assertEqual(ai._delta_text(await anext(stream)), "半段")
            self.assertFalse(ai_cache._memory_cache)
            self.assertFalse(ai_cache._locks)

    async def test_rate_limit_before_any_text_retries_once(self):
        self.status = 429
        self.response = TEXT + STOP + DONE
        with patch.object(asyncio, "sleep", AsyncMock()):
            await self.collect()
        self.assertEqual(self.calls, 2)

    async def test_note_sse_reports_truncation_instead_of_success(self):
        self.response = TEXT + frame(reason="length") + DONE
        response = await routes.generate_note(routes.NoteGeneratePayload(topic="知识", memoryEnabled=False),
                                              SimpleNamespace(id="test"))
        frames = [chunk async for chunk in response.body_iterator]
        self.assertEqual(frames[-1], DONE)
        self.assertIn('"type": "stream_error"', frames[-2])
        self.assertIn("上限", frames[-2])
        self.assertFalse(ai_cache._memory_cache)
