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
