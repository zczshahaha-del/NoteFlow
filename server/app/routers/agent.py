from __future__ import annotations
import logging
from contextlib import aclosing
from typing import AsyncGenerator, Optional
import anyio
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from starlette.types import Message, Receive, Scope, Send
from app.observability.context import log_failure
from app.config import cfg
from app.deps import CurrentUser, get_current_user, redis_rate_limit
from app.services.runtime_errors import public_error_message
from app.services.run_service import RunService
from app.services.agent_runtime import start_agent_run as _start_agent_run
from app.services.agent_checkpoints import agent_run_history as _agent_run_history, agent_task_snapshot as _agent_task_snapshot, latest_waiting_checkpoint as _latest_waiting_checkpoint, resolve_checkpoint_by_id as _resolve_checkpoint_by_id
from app.schemas.agent import AgentChatPayload, CheckpointBindPayload, CheckpointResolvePayload, RunCancelPayload

from app.services.agent_turn import chat, _prepare_chat_payload, _terminal_turn_response

router = APIRouter(prefix="/agent", tags=["agent"])
logger = logging.getLogger(__name__)
_active_chat_streams: dict[tuple[str, str], anyio.CancelScope] = {}
_HEARTBEAT_SECONDS = 5.0


class _ChatStreamResponse(StreamingResponse):
    def __init__(self, body: AsyncGenerator[str, None], *, user_id: str, run_id: str):
        super().__init__(
            body, media_type="text/event-stream; charset=utf-8",
            headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
        )
        self.run_key = (user_id, run_id)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        completed = False
        try:
            # Watch disconnects even while no model tokens are ready to send.
            async with anyio.create_task_group() as tasks:
                _active_chat_streams[self.run_key] = tasks.cancel_scope
                writer = anyio.Lock()
                next_ping = 0.0

                async def ping():
                    # SSE comments are invisible to clients and don't enter chat history.
                    await send({"type": "http.response.body", "body": b": keep-alive\n\n", "more_body": True})

                async def keep_alive():
                    nonlocal next_ping
                    try:
                        while True:
                            await anyio.sleep_until(next_ping)
                            async with writer:
                                if completed:
                                    return
                                if anyio.current_time() >= next_ping:
                                    await ping()
                                    next_ping = anyio.current_time() + _HEARTBEAT_SECONDS
                    except OSError:
                        tasks.cancel_scope.cancel()

                async def send_frame(message: Message):
                    nonlocal completed, next_ping
                    async with writer:
                        await send(message)
                        if message["type"] == "http.response.start":
                            # Flush the headers before planning can block the first token.
                            await ping()
                            tasks.start_soon(keep_alive)
                        elif not message.get("more_body", False):
                            completed = True
                        next_ping = anyio.current_time() + _HEARTBEAT_SECONDS

                async def stream():
                    try:
                        async with aclosing(self.body_iterator):
                            await self.stream_response(send_frame)
                    except OSError:
                        pass  # The client can disconnect during a send.
                    finally:
                        tasks.cancel_scope.cancel()

                tasks.start_soon(stream)
                await self.listen_for_disconnect(receive)
                tasks.cancel_scope.cancel()
        finally:
            _active_chat_streams.pop(self.run_key, None)
            if not completed:
                with anyio.CancelScope(shield=True):
                    try:
                        user_id, run_id = self.run_key
                        await RunService().cancel(user_id, run_id, "client_disconnected", cancel_checkpoints=False)
                    except Exception:
                        log_failure(logger, "chat_disconnect_settlement_failed", run_id=self.run_key[1])


@router.get("/checkpoints/latest")
async def latest_checkpoint(
    sessionId: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    checkpoint = await _latest_waiting_checkpoint(user.id, sessionId)
    return {"checkpoint": checkpoint}


@router.get("/runs/latest")
async def latest_run(
    sessionId: Optional[str] = None,
    user: CurrentUser = Depends(get_current_user),
):
    return await _agent_task_snapshot(user.id, sessionId)


@router.get("/runs")
async def list_runs(
    sessionId: Optional[str] = None,
    limit: int = 8,
    user: CurrentUser = Depends(get_current_user),
):
    return await _agent_run_history(user.id, sessionId, limit)


@router.get("/runs/{run_id}")
async def get_run(run_id: str, user: CurrentUser = Depends(get_current_user)):
    snapshot = await _agent_task_snapshot(user.id, run_id=run_id)
    if snapshot["task"] is None:
        raise HTTPException(404, detail="任务不存在。")
    return snapshot


@router.post("/runs/{run_id}/cancel")
async def cancel_run(
    run_id: str,
    payload: RunCancelPayload,
    user: CurrentUser = Depends(get_current_user),
):
    if not await RunService().cancel(user.id, run_id, payload.reason):
        return {"task": None}

    active = _active_chat_streams.get((user.id, run_id))
    if active is not None:
        active.cancel()
    return await _agent_task_snapshot(user.id, run_id=run_id)


@router.post("/checkpoints/{checkpoint_id}/bind")
async def bind_checkpoint(
    checkpoint_id: str,
    payload: CheckpointBindPayload,
    user: CurrentUser = Depends(get_current_user),
):
    patch = dict(payload.payload or {})
    if payload.editPreviewId:
        patch["editPreviewId"] = payload.editPreviewId
    if payload.draftId:
        patch["draftId"] = payload.draftId
    checkpoint = await _resolve_checkpoint_by_id(
        user_id=user.id,
        checkpoint_id=checkpoint_id,
        status="waiting_user_confirm",
        payload_patch=patch,
    )
    return {"checkpoint": checkpoint}


@router.post("/checkpoints/{checkpoint_id}/resolve")
async def resolve_checkpoint(
    checkpoint_id: str,
    payload: CheckpointResolvePayload,
    user: CurrentUser = Depends(get_current_user),
):
    status = payload.status if payload.status in {"resolved", "cancelled", "failed"} else "resolved"
    checkpoint = await _resolve_checkpoint_by_id(
        user_id=user.id,
        checkpoint_id=checkpoint_id,
        status=status,
        payload_patch=payload.payload,
    )
    return {"checkpoint": checkpoint}


@router.post("/chat", name="chat")
async def stream_chat_turn(
    payload: AgentChatPayload,
    user: CurrentUser = Depends(redis_rate_limit("agent-chat", cfg.AI_RATE_LIMIT)),
):
    payload = _prepare_chat_payload(payload)
    run_state = await _start_agent_run(payload, user.id, "planning")

    async def stream():
        try:
            response = await chat(payload, user, run_state=run_state)
        except Exception as exc:
            log_failure(logger, "chat_preparation_failed", run_id=run_state["run_id"])
            response = _terminal_turn_response(
                user_id=user.id, run_state=run_state, intent="unknown",
                answer=public_error_message(exc), status="failed",
            )
        async with aclosing(response.body_iterator) as body:
            async for frame in body:
                yield frame

    return _ChatStreamResponse(stream(), user_id=user.id, run_id=run_state["run_id"])
