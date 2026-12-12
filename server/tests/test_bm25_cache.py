import asyncio
import unittest
from types import SimpleNamespace

from app.rag.pipeline import bm25_cache as cache


class CorpusTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        cache.start()
        self.addAsyncCleanup(self.close)

    async def close(self):
        await cache.shutdown()
        cache.start()

    async def test_cancelled_waiters_do_not_cancel_build(self):
        entered, release = asyncio.Event(), asyncio.Event()
        calls = []
        key = ("owner", None)

        async def revision():
            entered.set()
            await release.wait()
            return 1

        async def load():
            calls.append(1)
            return []

        def build(nodes, rev, now):
            return SimpleNamespace(revision=rev, expires_at=now)

        def request():
            return cache.get(key, load, build, revision)

        requests = [asyncio.create_task(request()) for _ in range(12)]
        await entered.wait()
        for task in requests:
            task.cancel()
        await asyncio.gather(*requests, return_exceptions=True)
        release.set()
        await cache.building[key]
        self.assertEqual((await request()).revision, 1)
        self.assertEqual(calls, [1])

    async def test_updated_during_build(self):
        revisions = iter([1, 2, 2])
        async def revision():
            return next(revisions)
        async def load():
            return []

        value = await cache.get(("owner", None), load,
                                lambda n, r, t: SimpleNamespace(revision=r, expires_at=t), revision)
        self.assertEqual(value.revision, 2)
        self.assertEqual(len(cache.cache), 1)

    async def test_expired_probe_is_traced_when_corpus_was_invalidated(self):
        from time import monotonic
        from unittest.mock import AsyncMock, patch
        from app.rag.pipeline import retrieval as r

        async def wait_for_build(*args, **kwargs):
            await asyncio.Event().wait()

        # A live cache entry can be rejected by the revision check. The
        # fallback starts only after BM25 has used the shared deadline.
        cache.cache[("a", None)] = SimpleNamespace(expires_at=monotonic() + 30)
        with (patch.object(r.cfg, "RAG_CHANNEL_TIMEOUT_MS", 10),
              patch.object(r.cfg, "RAG_VECTOR_ENABLED", False),
              patch.object(r.cfg, "RAG_BM25_ENABLED", True),
              patch.object(r, "title_retrieve", AsyncMock(return_value=[])),
              patch.object(r, "bm25_retrieve", wait_for_build),
              patch.object(r, "literal_retrieve", wait_for_build)):
            result = await r.retrieve_candidates("a", "test")
        for name in ("bm25", "literal"):
            channel = result.trace["channels"][name]
            self.assertEqual(channel["status"], "timeout")
            self.assertGreater(channel["durationMs"], 0)

    async def test_size_limit_is_scoped_and_rechecked_after_change(self):
        versions = iter([1, 1, 1, 2, 2])
        calls = []

        async def check():
            return next(versions)

        async def load():
            calls.append(True)
            if len(calls) < 3:
                raise cache.TooLarge()
            return []

        for owner in ("a", "a", "b"):
            with self.assertRaises(cache.TooLarge):
                await cache.get((owner, None), load, None, check)
        self.assertEqual(len(calls), 2)
        value = await cache.get(("a", None), load, lambda n, r, t: SimpleNamespace(revision=r), check)
        self.assertEqual(value.revision, 2)
