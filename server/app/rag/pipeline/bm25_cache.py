"""One bounded build queue per application process, independent of request cancellation."""
import asyncio
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor

from app.config import cfg

cache = OrderedDict()
oversize = OrderedDict()
building = {}
timers = {}
executor = None
closed = False
build_count = 0


class TooLarge(Exception):
    pass


def start():
    global closed
    closed = False


async def get(key, load, build, recheck):
    global executor
    if closed:
        raise TooLarge()
    if key in building:
        return await asyncio.shield(building[key])
    if len(building) >= 5:
        raise TooLarge()
    if executor is None:
        executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="bm25")

    async def run():
        global build_count
        target = await recheck()
        # Remember only the limit decision, never the oversized text. A
        # membership/revision change always forces a fresh size check.
        ttl = cfg.RAG_QUERY_CACHE_TTL_SECONDS
        if key in oversize:
            previous, expiry = oversize[key]
            if ttl and previous == target and expiry > time.monotonic():
                oversize.move_to_end(key)
                raise TooLarge()
            del oversize[key]
        cached = cache.get(key)
        if (cfg.RAG_QUERY_CACHE_TTL_SECONDS and cached and cached.revision == target
                and cached.expires_at > time.monotonic()):
            cache.move_to_end(key)
            return cached
        cache.pop(key, None)
        for _ in range(2):
            try:
                nodes = await load()
            except TooLarge:
                if ttl and not closed:
                    oversize[key] = (target, time.monotonic() + min(30, ttl))
                    while len(oversize) > 4:
                        oversize.popitem(last=False)
                raise
            from app.services.observability import record_metric
            started = time.monotonic()
            build_count += 1
            value = await asyncio.get_running_loop().run_in_executor(executor, build, nodes, target, 0)
            record_metric("bm25", "build", duration_ms=(time.monotonic() - started) * 1000)
            current = await recheck()
            if current != target:
                target = current
                continue
            if cfg.RAG_QUERY_CACHE_TTL_SECONDS and not closed:
                value.expires_at = time.monotonic() + cfg.RAG_QUERY_CACHE_TTL_SECONDS
                cache[key] = value
                while len(cache) > 4:
                    cache.popitem(last=False)
            return value
        raise TooLarge()

    def finish(task):
        if building.get(key) is task:
            del building[key]
        if not task.cancelled():
            task.exception()

    task = building[key] = asyncio.create_task(run(), name="bm25-build")
    task.add_done_callback(finish)
    return await asyncio.shield(task)


def invalidate(owner):
    for entries in (cache, oversize):
        for key in list(entries):
            if key[0] == owner:
                entries.pop(key)
    if closed or not cfg.RAG_BM25_ENABLED or not cfg.RAG_QUERY_CACHE_TTL_SECONDS:
        return
    if owner in timers:
        timers.pop(owner).cancel()
    if len(timers) >= 5:
        return

    def warm():
        timers.pop(owner, None)
        from app.rag.pipeline.retrieval import _get_corpus
        task = asyncio.create_task(_get_corpus(owner, None))
        task.add_done_callback(lambda t: None if t.cancelled() else t.exception())

    timers[owner] = asyncio.get_running_loop().call_later(2, warm)


async def shutdown():
    global executor, closed
    closed = True
    for timer in timers.values():
        timer.cancel()
    timers.clear()
    if building:
        _, pending = await asyncio.wait(list(building.values()), timeout=3)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
    if executor:
        executor.shutdown(wait=False, cancel_futures=True)
        executor = None
    oversize.clear()
    cache.clear()
