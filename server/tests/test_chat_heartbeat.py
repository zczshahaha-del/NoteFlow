"""ASGI-level checks for the real chat stream, without a database or model."""
import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi.responses import StreamingResponse

from app.routers import agent
from app.schemas.agent import AgentChatPayload


class ChatHeartbeatTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.cancel = self.enterContext(patch.object(agent.RunService, "cancel", new_callable=AsyncMock))
        self.enterContext(patch.object(agent, "_start_agent_run", AsyncMock(return_value={"run_id": "r"})))
        self.enterContext(patch.object(agent, "_HEARTBEAT_SECONDS", 0.01))
        self.disconnect = asyncio.Event()
        self.events = []
        self.writing = False

    async def receive(self):
        await self.disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(self, message):
        self.assertFalse(self.writing, "Concurrent writes to the same ASGI connection")
        self.writing = True
        await asyncio.sleep(0)
        self.events.append(message)
        self.writing = False

    async def run_chat(self, prepare, send):
        with patch.object(agent, "chat", prepare):
            response = await agent.stream_chat_turn(AgentChatPayload(question="test"), SimpleNamespace(id="u"))
            await asyncio.wait_for(response({"type": "http"}, self.receive, send), timeout=2)
        self.assertNotIn(("u", "r"), agent._active_chat_streams)

    async def test_comments_during_planning_and_between_tokens(self):
        planning = asyncio.Event()
        generating = asyncio.Event()
        first = b'data: {"choices":[{"delta":{"content":"a"}}]}\n\n'
        done = b"data: [DONE]\n\n"

        async def body():
            yield first
            await generating.wait()
            yield done

        async def prepare(*args, **kwargs):
            await planning.wait()
            return StreamingResponse(body())

        async def send(message):
            await self.send(message)
            chunks = [event.get("body", b"") for event in self.events]
            if first in chunks:
                if chunks[-1].startswith(b":"):
                    generating.set()
            elif sum(chunk.startswith(b":") for chunk in chunks) >= 2:
                planning.set()

        await self.run_chat(prepare, send)
        headers = dict(self.events[0]["headers"])
        self.assertEqual(headers[b"x-accel-buffering"], b"no")
        self.assertIn(b"no-transform", headers[b"cache-control"])
        self.assertEqual(self.events[0]["status"], 200)
        self.assertEqual([e.get("more_body") for e in self.events[1:]].count(False), 1)
        self.assertFalse(self.events[-1]["more_body"])
        chunks = [e["body"] for e in self.events[1:-1]]
        self.assertTrue(chunks[0].startswith(b":"))
        self.assertTrue(all(c.endswith(b"\n\n") for c in chunks))
        self.assertEqual([c for c in chunks if not c.startswith(b":")], [first, done])
        self.cancel.assert_not_awaited()

    async def test_disconnect_or_failed_heartbeat_cancels_planning(self):
        for broken_pipe in (False, True):
            with self.subTest(broken_pipe=broken_pipe):
                self.disconnect.clear()
                self.cancel.reset_mock()
                started = asyncio.Event()
                stopped = asyncio.Event()

                async def prepare(*args, **kwargs):
                    started.set()
                    try:
                        await asyncio.Event().wait()
                    finally:
                        stopped.set()

                async def send(message):
                    await self.send(message)
                    if started.is_set() and message.get("body", b"").startswith(b":"):
                        if broken_pipe:
                            raise BrokenPipeError()
                        self.disconnect.set()

                await self.run_chat(prepare, send)
                self.assertTrue(stopped.is_set())
                self.cancel.assert_awaited_once_with("u", "r", "client_disconnected", cancel_checkpoints=False)

    async def test_stop_during_generation_closes_generator_without_late_writes(self):
        started = asyncio.Event()
        closed = asyncio.Event()

        async def body():
            try:
                yield b"data: partial\n\n"
                started.set()
                await asyncio.Event().wait()
            finally:
                closed.set()

        async def prepare(*args, **kwargs):
            return StreamingResponse(body())

        with patch.object(agent, "_agent_task_snapshot", new_callable=AsyncMock):
            task = asyncio.create_task(self.run_chat(prepare, self.send))
            await asyncio.wait_for(started.wait(), timeout=1)
            await agent.cancel_run("r", agent.RunCancelPayload(), SimpleNamespace(id="u"))
            await task
        self.cancel.assert_any_await("u", "r", "user_cancelled")
        self.assertTrue(closed.is_set())
        count = len(self.events)
        await asyncio.sleep(0.03)
        self.assertEqual(len(self.events), count)
