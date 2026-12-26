"""Per-account limits shared across processes, including provider retries."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
import hashlib
import json
import logging
from uuid import uuid4

import anyio
from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert

from app.config import cfg
from app.database import AsyncSessionLocal
from app.models.db import AiAllowance
from app.observability.context import log_failure, structured_log

logger = logging.getLogger(__name__)
_account: ContextVar[tuple[str, str] | None] = ContextVar("ai_account", default=None)
# Process death must not strand a slot indefinitely. Each release also checks
# a nonce so an expired call can never release its successor.
LEASE_SECONDS = 900
LEASE_DB_TIMEOUT = 5.0


def bind_interactive_user(user_id: str):
    # Set by authentication in the request task. Streaming child tasks inherit it.
    _account.set((user_id, "interactive"))


@contextmanager
def ai_account(user_id: str, lane: str = "background"):
    token = _account.set((user_id, lane))
    try:
        yield
    finally:
        _account.reset(token)


def _limits(lane):
    if lane == "background":
        return cfg.AI_BACKGROUND_CONCURRENCY, cfg.AI_BACKGROUND_DAILY_UNITS
    return cfg.AI_INTERACTIVE_CONCURRENCY, cfg.AI_INTERACTIVE_DAILY_UNITS


async def _renew_active(account, key, nonce, stop, deadline):
    """Extend only our live reservation. A failed renewal leaves the old deadline in force."""
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=LEASE_SECONDS / 3)
            return
        except TimeoutError:
            pass
        try:
            # Measure from before the transaction, never past the database lease.
            started = asyncio.get_running_loop().time()
            async with asyncio.timeout(LEASE_DB_TIMEOUT), AsyncSessionLocal.begin() as session:
                row = await session.get(AiAllowance, account, with_for_update=True)
                lease = row.leases.get(key) if row else None
                if not lease or lease[0] != nonce:
                    return
                now = float(await session.scalar(text("SELECT extract(epoch FROM clock_timestamp())")))
                if lease[1] <= now:
                    return
                row.leases = {**row.leases, key: [nonce, now + LEASE_SECONDS]}
            if not stop.is_set() and not deadline.expired():
                deadline.reschedule(started + LEASE_SECONDS)
        except Exception:
            log_failure(logger, "ai_lease_renewal_failed", lane=account[1])


@asynccontextmanager
async def _reserve(account, units, *, preview_key=None):
    lane = account[1]
    nonce = uuid4().hex
    prefix = "preview:" if preview_key else "call:"
    key = prefix + (hashlib.sha256(preview_key.encode()).hexdigest() if preview_key else nonce)
    # Shield the transaction boundary only. An ASGI disconnect must not
    # interrupt a commit between publishing a lease and registering cleanup.
    with anyio.CancelScope(shield=True):
        try:
            async with asyncio.timeout(LEASE_DB_TIMEOUT):
                started = asyncio.get_running_loop().time()
                await _acquire(account, units, key, prefix, nonce)
        except TimeoutError:
            raise HTTPException(503, "AI 额度检查超时，请稍后重试。", headers={"Retry-After": "5"}) from None
    stop = asyncio.Event()
    renewal = None
    deadline = asyncio.timeout_at(started + LEASE_SECONDS)
    try:
        await anyio.lowlevel.checkpoint_if_cancelled()
        async with deadline:
            renewal = asyncio.create_task(_renew_active(account, key, nonce, stop, deadline))
            yield
    except TimeoutError:
        if not deadline.expired():
            raise
        raise HTTPException(503, "AI 请求额度无法续期，请稍后重试。") from None
    finally:
        # The SSE task group remains cancelled at every await after disconnect.
        # Never hold a connection or shield the actual provider call.
        with anyio.CancelScope(shield=True):
            stop.set()
            if renewal is not None:
                await renewal
            try:
                async with asyncio.timeout(LEASE_DB_TIMEOUT), AsyncSessionLocal.begin() as session:
                    row = await session.get(AiAllowance, account, with_for_update=True)
                    if row and row.leases.get(key, [None])[0] == nonce:
                        row.leases = {k: v for k, v in row.leases.items() if k != key}
            except Exception:
                # The lease expires even when PostgreSQL is temporarily down.
                log_failure(logger, "ai_lease_release_failed", lane=lane)


async def _acquire(account, units, key, prefix, nonce):
    owner, lane = account
    concurrent, maximum = _limits(lane)
    async with AsyncSessionLocal.begin() as session:
        await session.execute(insert(AiAllowance).values(
            user_id=owner, lane=lane, day=0, units=0, leases={}
        ).on_conflict_do_nothing())
        row = await session.get(AiAllowance, account, with_for_update=True)
        now = float(await session.scalar(text("SELECT extract(epoch FROM clock_timestamp())")))
        day = int(now // 86400)
        if row.day != day:
            row.day, row.units = day, 0
        leases = {k: v for k, v in row.leases.items() if v[1] > now}
        if key in leases:
            raise HTTPException(409, "同一份修改预览正在生成，请稍后重试。")
        if sum(k.startswith(prefix) for k in leases) >= concurrent:
            raise HTTPException(429, "正在处理的 AI 请求过多，请稍后重试。", headers={"Retry-After": "5"})
        if row.units + units > maximum:
            structured_log(logger, logging.WARNING, "ai_budget_exceeded", lane=lane, limit=maximum)
            raise HTTPException(429, "本次请求将超出今日 AI 额度，请缩小范围或明天再试。")
        if row.units < maximum * 0.8 <= row.units + units:
            structured_log(logger, logging.WARNING, "ai_budget_warning", lane=lane, limit=maximum)
        row.units += units
        row.leases = {**leases, key: [nonce, now + LEASE_SECONDS]}


@asynccontextmanager
async def preview_request(user_id: str, key: str):
    with ai_account(user_id, "interactive"):
        if key:
            async with _reserve((user_id, "interactive"), 0, preview_key=key):
                yield
        else:
            yield


@asynccontextmanager
async def provider_attempt(payload: dict):
    account = _account.get()
    if account is None:
        # Offline tools without an authenticated owner use their own batch limits.
        yield
        return
    # Charge the full planned request before sending, even on timeout or cancel.
    units = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode())
    if "messages" in payload:
        units += payload.get("max_tokens") or 24000
    async with _reserve(account, units):
        yield
