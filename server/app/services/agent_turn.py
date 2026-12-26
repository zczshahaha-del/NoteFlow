from __future__ import annotations
import asyncio
import logging
import time
from contextlib import aclosing
from typing import Any, Optional
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from app.database import AsyncSessionLocal
from app.deps import CurrentUser
from app.memory.context import MemoryContextService
from app.memory.chat_learning import memory_history_for_run as _memory_history
from app.rag.service import RagRequest, configured_rag_service
from app.repositories.drafts import DraftRepository
from app.repositories.notes import NoteRepository
from app.services.ai import ChatMessage, ChatRequest, stream_chat
from app.services.context_planner import ContextPlan
from app.services.draft_trace import DraftRunLink, draft_stage
from app.memory.planning import memory_read_plan_from_turn_plan
from app.services.runtime_errors import public_error_message
from app.agent.sse import encode_event
from app.observability.context import log_failure, trace_scope
from app.agent.langgraph_readonly import new_readonly_state, postgres_checkpointer, stream_readonly_graph
from app.agent.langgraph_turn import graph_waiting_for_clarification, invoke_turn_graph, new_turn_state
from app.services.agent_runtime import finish_agent_run as _finish_agent_run, record_tool_trace as _record_tool_trace, start_agent_run as _start_agent_run, update_agent_run_intent as _update_agent_run_intent
from app.services.agent_checkpoints import RunStopped, create_checkpoint as _create_checkpoint, latest_waiting_checkpoint as _latest_waiting_checkpoint
from app.memory.agent import auto_save_memory_from_question as _auto_save_memory_from_question, history_recall_context as _history_recall_context, list_memories_for_agent as _list_memories_for_agent, memory_context_from_records as _memory_context_from_records, memory_fallback_answer as _memory_fallback_answer, memory_tool_context as _memory_tool_context, query_memories_for_agent as _query_memories_for_agent, save_memory_from_question as _save_memory_from_question, delete_memories_from_question as _delete_memories_from_question, disable_memory_for_user as _disable_memory_for_user
from app.schemas.agent import AgentChatPageState, AgentChatPayload
from app.services.turn_planner import ContextSource, PrimaryIntent, TurnPlan
from app.services.selection_context import SELECTION_LIMIT, has_selection_scope, whole_note_id

logger = logging.getLogger(__name__)


def _event_delta_text(data: dict[str, Any]) -> str:
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        return ""
    delta = choices[0].get("delta") or {}
    return str(delta.get("content") or "") if isinstance(delta, dict) else ""


def _langgraph_response(
    *, payload: AgentChatPayload, user_id: str, intent: str,
    run_state: dict[str, Any], turn_plan: TurnPlan, memory_enabled: bool,
) -> StreamingResponse:
    session_id = run_state["session_id"]
    run_id = run_state["run_id"]
    route_step_id = run_state["route_step_id"]
    state = new_readonly_state(
        user_id=user_id,
        question=payload.question,
        mode=payload.mode,
        history=[item.model_dump() for item in payload.history],
        page_state=_page_state_dict(payload.pageState) or {},
        turn_plan=turn_plan.model_dump(mode="json"),
        memory_enabled=memory_enabled,
        session_id=session_id,
        run_id=run_id,
        trace_id=run_state.get("trace_id") or "",
        thread_id=session_id,
    )

    async def stream():
        first_started = time.monotonic()
        answer_parts: list[str] = []
        sources: list[dict] = []
        context_mode: Optional[str] = None
        retrieval = {}
        failed = False
        error_message = ""
        done_event = None
        with trace_scope(
            trace_id=run_state.get("trace_id") or "",
            session_id=session_id, run_id=run_id, node="langgraph",
        ):
            trace = await _record_tool_trace(
                user_id=user_id, run_id=run_id, step_id=route_step_id,
                tool_name="agent_runtime", action="langgraph_readonly",
                status="success", duration_ms=0,
                input_summary=payload.question,
                output_summary="LangGraph fixed runtime",
                metadata={"runtime": "langgraph", "ragProvider": "llamaindex"},
            )
            yield _sse_format(trace)
            try:
                async with (
                    postgres_checkpointer() as saver,
                    aclosing(stream_readonly_graph(state, checkpointer=saver)) as events,
                ):
                    async for event in events:
                        data = event.to_wire()
                        if event.type == "agent_session":
                            data.setdefault("intent", intent)
                            data["memoryEnabled"] = memory_enabled
                        elif event.type == "choices" and not failed:
                            delta = _event_delta_text(data)
                            if delta and not answer_parts:
                                from app.services.observability import record_metric
                                record_metric("agent", "first_token", duration_ms=(time.monotonic() - first_started) * 1000)
                            if delta:
                                answer_parts.append(delta)
                        elif event.type == "answer_replace":
                            answer_parts = [str(data.get("content") or "")]
                        elif event.type == "context":
                            retrieval = {key: data[key] for key in ("retrievalStatus", "retrievalReasons") if key in data}
                            context_mode = data.get("contextMode")
                            sources = list(data.get("sources") or [])
                        elif event.type == "agent_error":
                            failed = True
                            error_message = str(data.get("message") or "LangGraph failed")
                        elif event.type == "agent_done":
                            done_event = data
                            continue
                        yield _sse_format(data)
            except Exception as exc:
                failed = True
                error_message = public_error_message(exc)
                yield _sse_format(_agent_error_event(session_id, run_id, error_message))

            answer = "".join(answer_parts).strip()
            terminal = (done_event or {}).get("status")
            if not failed and terminal not in {"completed", "cancelled"}:
                failed = True
                error_message = "回答未完成，请重试。"
                yield _sse_format(_agent_error_event(session_id, run_id, error_message, "ai_stream_incomplete"))
            status = "failed" if failed else terminal
            committed = await _finish_agent_run(
                user_id=user_id, session_id=session_id, run_id=run_id,
                status=status, answer=answer,
                context_mode=context_mode, sources=sources, message_metadata=retrieval,
                error_message=error_message or None,
                learn_from_chat=status == "completed" and memory_enabled and not payload.retryAnswerOnly,
            )
            yield _sse_format({**(done_event or _agent_done_event(session_id, run_id)), "status": status if committed else "cancelled"})
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        stream(), media_type="text/event-stream; charset=utf-8",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


def _sse_format(data: dict) -> str:
    return encode_event(data)


def _short(text: str, limit: int = 180) -> str:
    normalized = " ".join((text or "").split())
    if len(normalized) <= limit:
        return normalized
    return normalized[:limit].rstrip() + "..."


def _context_plan_from_turn_plan(plan: TurnPlan) -> ContextPlan:
    sources = set(plan.context_sources)
    intent_map = {
        PrimaryIntent.GENERAL_CHAT: "general_chat",
        PrimaryIntent.NOTE_CREATE: "note_draft_create",
        PrimaryIntent.NOTE_EDIT: "note_edit_create",
        PrimaryIntent.DRAFT_REVISE: "note_draft_continue",
        PrimaryIntent.MEMORY: "memory_manage",
        PrimaryIntent.UNKNOWN: "general_chat",
    }
    intent = intent_map[plan.primary_intent]
    if ContextSource.KNOWLEDGE_BASE in sources:
        intent = "note_search"
    parameters = plan.intent_parameters
    return ContextPlan(
        primary_intent=intent,
        confidence=plan.confidence,
        reply_surface=(
            "draft_workspace"
            if intent == "note_draft_create"
            else "editor_patch"
            if intent == "note_edit_create"
            else "note_reference"
            if intent == "note_search"
            else "chat_bubble"
        ),
        memory_action=parameters.memory_action,
        context_plan={
            "use_current_selection": ContextSource.SELECTED_TEXT in sources,
            "use_current_note": ContextSource.CURRENT_NOTE in sources,
            "search_note_library": ContextSource.KNOWLEDGE_BASE in sources,
            "read_user_memory": ContextSource.USER_MEMORY in sources,
            "write_user_memory": False,
            "continue_working_task": False,
            "topic": parameters.topic or "",
            "focus": parameters.requirements,
        },
        draft_request={
            "topic": parameters.topic or "",
            "brief": parameters.requirements,
            "note_type": "智能笔记",
            "source_mode": "model_knowledge",
            "style": "按用户需求自动组织",
        }
        if intent == "note_draft_create"
        else {},
        edit_request={
            "target_type": "selection" if ContextSource.SELECTED_TEXT in sources else "note",
            "instruction": parameters.instruction,
        }
        if intent == "note_edit_create"
        else {},
        memory_read_request={
            "query": parameters.memory_query,
            "canonicalKey": parameters.memory_key,
            "scope": parameters.memory_scope,
            "layers": list(parameters.memory_layers),
            "memoryTypes": list(parameters.memory_types),
        }
        if intent == "memory_manage"
        else {},
        reason=plan.reason,
        source=plan.source,
    )


def _terminal_turn_response(
    *,
    user_id: str,
    run_state: dict[str, Any],
    intent: str,
    answer: str,
    turn_plan: TurnPlan | None = None,
    status: str = "completed",
) -> StreamingResponse:
    session_id = run_state["session_id"]
    run_id = run_state["run_id"]

    async def stream():
        yield _sse_format(
            {
                "type": "agent_session",
                "memoryEnabled": False,
                "sessionId": session_id,
                "runId": run_id,
                "intent": intent,
            }
        )
        if turn_plan is not None:
            yield _sse_format(
                {
                    "type": "tool_trace",
                    "toolName": "turn_planner",
                    "action": turn_plan.result.value,
                    "status": "success",
                    "metadata": {"turnPlan": turn_plan.model_dump(mode="json"), "silent": True},
                }
            )
        if status == "failed":
            yield _sse_format(_agent_error_event(session_id, run_id, answer))
        else:
            yield _sse_format(_choice_delta(answer))
        committed = await _finish_agent_run(
            user_id=user_id,
            session_id=session_id,
            run_id=run_id,
            status=status,
            answer="" if status == "failed" else answer,
            error_message=answer if status == "failed" else None,
        )
        yield _sse_format(_agent_done_event(session_id, run_id, status if committed else "cancelled"))
        yield "data: [DONE]\n\n"

    return StreamingResponse(
        stream(),
        media_type="text/event-stream; charset=utf-8",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


def _page_state_dict(page_state: AgentChatPageState | None) -> dict[str, Any] | None:
    return page_state.model_dump() if page_state else None


async def _bound_draft(user_id: str, session_id: str, requested_id: str | None):
    checkpoint = await _latest_waiting_checkpoint(user_id, session_id)
    draft_id = (checkpoint or {}).get("payload", {}).get("draftId")
    if (
        not draft_id or (checkpoint or {}).get("checkpointType") != "draft_workspace"
        or (requested_id and draft_id != requested_id)
    ):
        return None, None
    async with AsyncSessionLocal() as session:
        draft = await DraftRepository(session).get(user_id, draft_id)
    if not draft or draft.status in {"saved", "canceled"}:
        return None, None
    return checkpoint, draft


def _note_sources_fallback(sources: list[dict]) -> str:
    if not sources:
        return "我在你的笔记里没有找到相关内容。"
    return "我找到了相关笔记，但当前 AI 服务不可用，暂时无法根据笔记生成回答。[1]"


def _infer_edit_target_type(question: str) -> Optional[str]:
    from app.services.edit_scope import infer_edit_target
    return infer_edit_target(question)


async def _checkpoint_for_plan(user_id: str, session_id: Optional[str], intent: str) -> Optional[dict]:
    if intent in {"resume_work", "note_draft_continue", "confirm_action", "cancel_action", "note_edit_revise"}:
        return await _latest_working_checkpoint(user_id, session_id)
    if session_id:
        return await _latest_waiting_checkpoint(user_id, session_id)
    return None


async def _effective_memory_enabled(user_id: str, requested: bool) -> bool:
    return await MemoryContextService().enabled(user_id=user_id, requested=requested)


def _choice_delta(text: str) -> dict:
    return {
        "choices": [
            {
                "delta": {"content": text},
                "finish_reason": "stop",
            }
        ]
    }


def _agent_done_event(session_id: str, run_id: str, status: str = "completed") -> dict:
    return {
        "type": "agent_done",
        "sessionId": session_id,
        "runId": run_id,
        "status": status,
    }


def _public_error_message(exc: Exception) -> str:
    return public_error_message(exc)


def _agent_error_event(session_id: str, run_id: str, message: str, code: str = "agent_failed") -> dict:
    return {
        "type": "agent_error",
        "sessionId": session_id,
        "runId": run_id,
        "status": "failed",
        "code": code,
        "message": message,
    }


def _tool_action(tool_name: str, action: str, payload: dict, message: str) -> dict:
    return {
        "type": "tool_action",
        "toolName": tool_name,
        "action": action,
        "payload": payload,
        "message": message,
    }


def _draft_seed_from_plan(context_plan: ContextPlan, question: str) -> str:
    draft_request = context_plan.draft_request or {}
    context = context_plan.context_plan or {}
    for value in (
        draft_request.get("topic"),
        context.get("topic"),
        draft_request.get("title"),
    ):
        text = _short(str(value or ""), 140).strip()
        if text:
            return text
    return question


def _draft_seed_for_continue(
    context_plan: ContextPlan,
    checkpoint: dict | None,
    page_state: AgentChatPageState | None,
    question: str,
) -> str:
    checkpoint_payload = (checkpoint or {}).get("payload") or {}
    for value in (
        page_state.activeDraftTopic if page_state else "",
        page_state.activeDraftTitle if page_state else "",
        page_state.draftSeed if page_state else "",
        checkpoint_payload.get("draftTopic"),
        checkpoint_payload.get("draftTitle"),
        checkpoint_payload.get("seed"),
        (context_plan.draft_request or {}).get("topic"),
        (context_plan.context_plan or {}).get("topic"),
    ):
        text = _short(str(value or ""), 140).strip()
        if text:
            return text
    return _draft_seed_from_plan(context_plan, question)


def _working_memory_summary(checkpoint: dict | None) -> str:
    if not checkpoint:
        return ""
    working = checkpoint.get("workingMemory") or (checkpoint.get("payload") or {}).get("workingMemory") or {}
    if not working:
        return ""
    title = working.get("title") or "进行中的任务"
    current = working.get("currentStep") or "等待继续"
    pending = working.get("pendingSteps") or []
    pending_text = "、".join(str(item) for item in pending[:3]) if pending else "等待下一步操作"
    return f"{title}；当前步骤：{current}；下一步：{pending_text}"


async def _latest_working_checkpoint(user_id: str, session_id: Optional[str] = None) -> Optional[dict]:
    checkpoint = await _latest_waiting_checkpoint(user_id, session_id)
    if checkpoint:
        return checkpoint
    if session_id:
        return await _latest_waiting_checkpoint(user_id, None)
    return None


async def _finish_action(**outcome):
    if await _finish_agent_run(**outcome) is False:
        raise RunStopped()


async def _complete_tool_only_run(
    *,
    user_id: str,
    session_id: str,
    run_id: str,
    route_step_id: str,
    tool_name: str,
    action: str,
    answer: str,
    input_summary: str,
    output_summary: str,
    metadata: Optional[dict] = None,
    message_metadata: Optional[dict] = None,
) -> dict:
    trace = await _record_tool_trace(
        user_id=user_id,
        run_id=run_id,
        step_id=route_step_id,
        tool_name=tool_name,
        action=action,
        status="success",
        duration_ms=0,
        input_summary=input_summary,
        output_summary=output_summary,
        metadata=metadata or {},
    )
    await _finish_action(
        user_id=user_id,
        session_id=session_id,
        run_id=run_id,
        status="completed",
        answer=answer,
        message_metadata=message_metadata,
    )
    return trace


def _prepare_chat_payload(payload: AgentChatPayload) -> AgentChatPayload:
    if payload.pageState and payload.pageState.contextScope == "none" and payload.mode != "ask_notes":
        payload = payload.model_copy(update={
            "documentTitle": "", "documentContent": "",
            "pageState": payload.pageState.model_copy(update={
                "currentNoteId": None, "currentSectionId": None, "selectedText": "",
                "selectionContext": None, "unsavedContent": "", "dirty": False,
            }),
        })
    page_state_dict = _page_state_dict(payload.pageState) or {}
    selection_scope = has_selection_scope(page_state_dict)
    if payload.pageState and (selection_scope or whole_note_id(page_state_dict, payload.question)):
        if selection_scope and len(payload.pageState.selectedText.strip()) > SELECTION_LIMIT:
            raise HTTPException(422, detail="选中文字超过 4000 字，请缩小选区后再发送。")
        # Strip any editor document before planning or checkpointing a request
        # that will use a selection or retrieve limited saved excerpts.
        payload = payload.model_copy(update={
            "mode": "chat",
            "documentContent": "",
            "pageState": payload.pageState.model_copy(update={"unsavedContent": ""}),
        })
    return payload


async def handle_checkpoint_action(
    active_checkpoint, intent, page_state, user, session_id, run_id, route_step_id,
    payload, memory_enabled,
):
    checkpoint_payload = (active_checkpoint or {}).get("payload") or {}
    checkpoint_id = (active_checkpoint or {}).get("id")
    checkpoint_type = (active_checkpoint or {}).get("checkpointType")
    if intent == "cancel_action" and (
        checkpoint_type == "draft_workspace" or (page_state and page_state.centerMode == "draft")
    ):
        answer = "已取消当前草稿任务。"
        trace = await _complete_tool_only_run(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            route_step_id=route_step_id,
            tool_name="note_draft_tool",
            action="cancel_draft",
            answer=answer,
            input_summary=payload.question,
            output_summary=answer,
            metadata={"checkpointId": checkpoint_id},
        )
        yield _sse_format(trace)
        yield _sse_format(
            _tool_action(
                "note_draft_tool",
                "cancel_draft",
                {"checkpointId": checkpoint_id},
                answer,
            )
        )
        yield _sse_format(_choice_delta(answer))
        yield _sse_format(
            {
                "type": "agent_done",
                "sessionId": session_id,
                "runId": run_id,
                "status": "completed",
            }
        )
        yield "data: [DONE]\n\n"
        return

    edit_preview_id = (
        page_state.activeEditPreviewId
        if page_state and page_state.activeEditPreviewId
        else checkpoint_payload.get("editPreviewId")
    )
    if not edit_preview_id:
        answer = "当前没有等待确认的修改预览。请先让我生成修改预览。"
        yield _sse_format(_choice_delta(answer))
        await _finish_action(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            status="completed",
            answer=answer,
        )
        yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
        yield "data: [DONE]\n\n"
        return

    if intent == "confirm_action":
        tool_action = "apply_preview"
        answer = "我会应用当前修改预览，并保存旧版本。"
    elif intent == "cancel_action":
        tool_action = "cancel_preview"
        answer = "我会取消当前修改预览，正式笔记不会变化。"
    else:
        tool_action = "revise_preview"
        answer = "我会基于当前预览继续调整，仍然不会写回正式笔记。"

    trace = await _complete_tool_only_run(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        route_step_id=route_step_id,
        tool_name="note_edit_tool",
        action=tool_action,
        answer=answer,
        input_summary=payload.question,
        output_summary=answer,
        metadata={"checkpointId": checkpoint_id, "editPreviewId": edit_preview_id},
    )
    yield _sse_format(trace)
    yield _sse_format(
        _tool_action(
            "note_edit_tool",
            tool_action,
            {
                "editPreviewId": edit_preview_id,
                "instruction": payload.question,
                "checkpointId": checkpoint_id,
            },
            answer,
        )
    )
    yield _sse_format(_choice_delta(answer))
    if memory_enabled:
        await _auto_save_memory_from_question(
            user.id, payload.question, await _memory_history(user.id, run_id),
        )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_resume(
    active_checkpoint, user, session_id, run_id, route_step_id, payload,
):
    checkpoint = active_checkpoint
    if not checkpoint:
        answer = "我这边没有找到正在等待继续的任务。你可以直接告诉我接下来要做什么。"
        yield _sse_format(_choice_delta(answer))
        await _finish_action(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            status="completed",
            answer=answer,
        )
        yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
        yield "data: [DONE]\n\n"
        return

    checkpoint_type = checkpoint.get("checkpointType")
    payload_data = checkpoint.get("payload") or {}
    summary = _working_memory_summary(checkpoint)
    if checkpoint_type == "draft_workspace":
        answer = f"可以，继续上次的草稿任务：{summary}。我会把草稿工作区打开，你可以接着生成大纲或正文。"
        tool_name = "note_draft_tool"
        action = "open_draft_workspace"
        action_payload = {
            "seed": payload_data.get("seed", ""),
            "draftId": payload_data.get("draftId"),
            "checkpointId": checkpoint.get("id"),
            "checkpoint": checkpoint,
            "resume": True,
        }
    elif checkpoint_type == "edit_preview":
        answer = f"可以，继续上次的修改预览：{summary}。你可以继续调整，也可以输入“应用吧”或“取消”。"
        tool_name = "note_edit_tool"
        action = "resume_edit_preview"
        action_payload = {
            "editPreviewId": payload_data.get("editPreviewId"),
            "noteId": payload_data.get("noteId"),
            "checkpointId": checkpoint.get("id"),
            "checkpoint": checkpoint,
        }
    else:
        answer = f"可以，继续上次的任务：{summary or '等待下一步操作'}。"
        tool_name = "agent_working_memory"
        action = "resume_task"
        action_payload = {"checkpointId": checkpoint.get("id")}

    trace = await _complete_tool_only_run(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        route_step_id=route_step_id,
        tool_name=tool_name,
        action=action,
        answer=answer,
        input_summary=payload.question,
        output_summary=answer,
        metadata={
            "checkpointId": checkpoint.get("id"),
            "checkpointType": checkpoint_type,
            "workingMemory": checkpoint.get("workingMemory"),
        },
    )
    yield _sse_format(trace)
    yield _sse_format({"type": "checkpoint", "checkpoint": checkpoint})
    yield _sse_format(_tool_action(tool_name, action, action_payload, answer))
    yield _sse_format(_choice_delta(answer))
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_history(
    user, payload, run_id, route_step_id, answer_parts, intent, session_id,
):
    started = time.perf_counter()
    recall_context, episodes = await _history_recall_context(user.id, payload.question)
    trace = await _record_tool_trace(
        user_id=user.id,
        run_id=run_id,
        step_id=route_step_id,
        tool_name="memory_tool",
        action="history_recall",
        status="success",
        duration_ms=int((time.perf_counter() - started) * 1000),
        input_summary=payload.question,
        output_summary=f"读取 {len(episodes)} 条历史事件",
        metadata={"episodeCount": len(episodes), "silent": True},
    )
    yield _sse_format(trace)
    chat_req = ChatRequest(
        question=payload.question,
        documentTitle="NoteFlow 历史回忆上下文",
        documentContent=recall_context,
        history=[ChatMessage(role=m.role, text=m.text) for m in payload.history],
        maxTokens=payload.maxTokens or 900,
        temperature=payload.temperature,
    )
    ai_started = time.perf_counter()
    try:
        async with aclosing(stream_chat(chat_req)) as chunks:
            async for chunk in chunks:
                choice = (chunk.get("choices") or [{}])[0]
                delta = ((choice.get("delta") or {}).get("content")) or ""
                if delta:
                    answer_parts.append(delta)
                yield _sse_format(chunk)
    except ValueError as e:
        if "not configured" not in str(e).lower():
            raise
        if episodes:
            fallback = "我记得最近有这些相关事情：\n" + "\n".join(
                f"{index}. {episode.get('content')}" for index, episode in enumerate(episodes, start=1)
            )
        else:
            fallback = "我暂时没有找到足够明确的历史记录。你可以给我一个关键词，我再帮你找。"
        answer_parts.append(fallback)
        yield _sse_format(_choice_delta(fallback))

    answer = "".join(answer_parts).strip()
    ai_trace = await _record_tool_trace(
        user_id=user.id,
        run_id=run_id,
        step_id=route_step_id,
        tool_name="ai_chat",
        action="stream_answer",
        status="success",
        duration_ms=int((time.perf_counter() - ai_started) * 1000),
        input_summary=payload.question,
        output_summary=f"生成 {len(answer)} 个字符",
        metadata={"intent": intent},
    )
    yield _sse_format(ai_trace)
    await _finish_action(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        status="completed",
        answer=answer,
    )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_memory(
    memory_enabled, user, run_id, route_step_id, payload, session_id, context_plan,
    turn_plan, intent,
):
    if not memory_enabled:
        answer = "本轮已关闭记忆，未读取或修改长期记忆。"
        trace = await _record_tool_trace(
            user_id=user.id,
            run_id=run_id,
            step_id=route_step_id,
            tool_name="memory_tool",
            action="memory_disabled",
            status="success",
            duration_ms=0,
            input_summary=payload.question,
            output_summary=answer,
            metadata={"memoryEnabled": False, "silent": True},
        )
        yield _sse_format(trace)
        yield _sse_format(_choice_delta(answer))
        await _finish_action(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            status="completed",
            answer=answer,
        )
        yield _sse_format(
            {
                "type": "agent_done",
                "sessionId": session_id,
                "runId": run_id,
                "status": "completed",
            }
        )
        yield "data: [DONE]\n\n"
        return

    started = time.perf_counter()
    memory_action = (
        context_plan.memory_action
        if context_plan.memory_action
        in {"read", "list", "write", "update", "delete", "disable"}
        else "read"
    )
    if memory_action == "list":
        tool_summary, memories = await _list_memories_for_agent(user.id)
        action = "list_memories"
        output_summary = f"读取 {len(memories)} 条长期记忆"
    elif memory_action == "read":
        try:
            async with asyncio.timeout(8):
                tool_summary, memories = await _query_memories_for_agent(
                    user.id,
                    payload.question,
                    payload.history,
                    read_plan=memory_read_plan_from_turn_plan(
                        turn_plan, question=payload.question,
                    ),
                )
        except TimeoutError:
            raise ValueError("暂时查不到你的个人资料，请稍后重试。") from None
        action = "list_memories"
        output_summary = f"读取 {len(memories)} 条长期记忆"
    elif memory_action == "delete":
        tool_summary, memories = await _delete_memories_from_question(
            user.id,
            payload.question,
            canonical_keys=(
                [turn_plan.intent_parameters.memory_key]
                if turn_plan.intent_parameters.memory_key
                else []
            ),
            memory_types=list(turn_plan.intent_parameters.memory_types),
        )
        action = "delete_memories"
        output_summary = tool_summary
    elif memory_action == "disable":
        tool_summary, memories = await _disable_memory_for_user(user.id)
        action = "disable_memory"
        output_summary = tool_summary
    else:
        tool_summary, memories = await _save_memory_from_question(user.id, payload.question, await _memory_history(user.id, run_id))
        action = "save_memory"
        output_summary = tool_summary
    trace = await _record_tool_trace(
        user_id=user.id,
        run_id=run_id,
        step_id=route_step_id,
        tool_name="memory_tool",
        action=action,
        status="success",
        duration_ms=int((time.perf_counter() - started) * 1000),
        input_summary=payload.question,
        output_summary=output_summary,
        metadata={"memoryCount": len(memories)},
    )
    yield _sse_format(trace)
    yield _sse_format(
        _tool_action(
            "memory_tool",
            action,
            {"memories": memories},
            "长期记忆工具已完成，正在组织回复。",
        )
    )
    from app.memory.control import uses_engine
    if action == "list_memories" and memory_action == "read" and not memories:
        tool_summary = "我还没有找到能回答这个问题的记忆。"
    if (action != "list_memories" or (memory_action == "read" and not memories)) and await uses_engine(user.id):
        # Management acknowledgements use actual operation results;
        # queued/empty saves cannot be rewritten into success by an LLM.
        yield _sse_format(_choice_delta(tool_summary))
        await _finish_action(user_id=user.id, session_id=session_id,
            run_id=run_id, status="completed", answer=tool_summary)
        yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
        yield "data: [DONE]\n\n"
        return
    memory_result_context = _memory_tool_context(action, memories, payload.question)
    # Planning can use the conversation to resolve the question. The
    # answer must use the resolved records, since old turns can contain
    # values that have since been corrected or deleted.
    chat_req = ChatRequest(
        question=payload.question,
        documentTitle="NoteFlow 长期记忆工具结果",
        documentContent=memory_result_context,
        history=[] if action == "list_memories" else [
            ChatMessage(role=m.role, text=m.text) for m in payload.history
        ],
        maxTokens=payload.maxTokens or 900,
        temperature=payload.temperature,
    )
    answer_parts: list[str] = []
    ai_started = time.perf_counter()
    try:
        async with aclosing(stream_chat(chat_req)) as chunks:
            async for chunk in chunks:
                choice = (chunk.get("choices") or [{}])[0]
                delta = ((choice.get("delta") or {}).get("content")) or ""
                if delta:
                    answer_parts.append(delta)
                yield _sse_format(chunk)
    except ValueError as e:
        if "not configured" not in str(e).lower():
            raise
        fallback = _memory_fallback_answer(action, memories)
        answer_parts.append(fallback)
        yield _sse_format(_choice_delta(fallback))

    answer = "".join(answer_parts).strip() or tool_summary
    ai_trace = await _record_tool_trace(
        user_id=user.id,
        run_id=run_id,
        step_id=route_step_id,
        tool_name="ai_chat",
        action="stream_answer",
        status="success",
        duration_ms=int((time.perf_counter() - ai_started) * 1000),
        input_summary=payload.question,
        output_summary=f"生成 {len(answer)} 个字符",
        metadata={"intent": intent, "memoryAction": action},
    )
    yield _sse_format(ai_trace)
    await _finish_action(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        status="completed",
        answer=answer,
    )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_clarification(
    context_plan, user, session_id, run_id,
):
    answer = context_plan.clarification_question.strip() or "在生成课程前，我想先确认一下：你目前的基础、学习目标，以及希望学到什么深度？"
    yield _sse_format(_choice_delta(answer))
    await _finish_action(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        status="completed",
        answer=answer,
    )
    yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
    yield "data: [DONE]\n\n"
    return


async def handle_draft_continue(
    user, session_id, page_state_dict, run_id, turn_plan, route_step_id, payload,
    memory_enabled,
):
    checkpoint, draft = await _bound_draft(user.id, session_id, page_state_dict.get("boundDraftId"))
    if not draft or draft.id != page_state_dict.get("boundDraftId") or draft.status not in {"outline_ready", "assembled"}:
        answer = (
            "这篇草稿当前不能继续修改。请打开对应草稿，等正在进行的操作结束后再试。"
            if page_state_dict.get("boundDraftId")
            else "这段对话里没有可接着修改的草稿。请回到那篇草稿的对话再试。"
        )
        yield _sse_format(_choice_delta(answer))
        await _finish_action(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            status="completed",
            answer=answer,
        )
        yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
        yield "data: [DONE]\n\n"
        return

    action = "revise_body" if draft.status == "assembled" else "regenerate_outline"
    answer = "我会按你的要求修改这篇草稿正文。" if action == "revise_body" else "我会按你的要求调整这篇草稿的大纲。"
    metadata = {
        "seed": checkpoint["payload"].get("seed") or draft.topic,
        "feedback": turn_plan.intent_parameters.instruction,
        "checkpointId": checkpoint["id"],
        "draftId": draft.id,
        "expectedUpdatedAt": draft.updated_at.isoformat(),
    }
    trace = await _complete_tool_only_run(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        route_step_id=route_step_id,
        tool_name="note_draft_tool",
        action=action,
        answer=answer,
        input_summary=payload.question,
        output_summary="续改当前草稿",
        metadata=metadata,
    )
    yield _sse_format(trace)
    if checkpoint:
        yield _sse_format({"type": "checkpoint", "checkpoint": checkpoint})
    yield _sse_format(
        _tool_action(
            "note_draft_tool",
            action,
            {**metadata, "checkpoint": checkpoint},
            answer,
        )
    )
    yield _sse_format(_choice_delta(answer))
    if memory_enabled:
        await _auto_save_memory_from_question(
            user.id, payload.question, await _memory_history(user.id, run_id),
        )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_draft_create(
    context_plan, payload, draft_source_id, user, session_id, run_id, intent,
    route_step_id, memory_enabled,
):
    draft_runtime = "database"
    draft_seed = _draft_seed_from_plan(context_plan, payload.question)
    draft_raw_request = payload.question
    # A brief based on a source note must not turn old chats into
    # writing instructions. Generation reads current memory itself.
    planned_brief = _short(
        draft_raw_request if draft_source_id else str((context_plan.draft_request or {}).get("brief") or ""),
        2000,
    ).strip()
    source_reference = {"sourceNoteId": draft_source_id} if draft_source_id else {}
    draft_request = {**context_plan.draft_request, "brief": planned_brief, **source_reference}
    answer = (
        f"我会为你整理{draft_seed or '这份笔记'}的大纲。"
        "你可以先调整卡片里的标题和要求，再开始生成。"
    )
    checkpoint = await _create_checkpoint(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        intent=intent,
        checkpoint_type="draft_workspace",
        payload={
            "seed": draft_seed,
            "rawRequest": draft_raw_request,
            "draftRequest": draft_request,
            **source_reference,
            "manualOutline": True,
            "draftBrief": {"title": draft_seed, "requirements": planned_brief, "rawRequest": draft_raw_request},
            "runtime": draft_runtime,
        },
    )
    trace = await _complete_tool_only_run(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        route_step_id=route_step_id,
        tool_name="note_draft_tool",
        action="open_draft_workspace",
        answer=answer,
        input_summary=payload.question,
        output_summary="打开 AI 草稿工作区",
        metadata={
            "seed": draft_seed,
            "rawRequest": draft_raw_request,
            "draftRequest": draft_request,
            "runtime": draft_runtime,
        },
        message_metadata={
            "draftCard": {
                "seed": draft_seed,
                "checkpointId": checkpoint["id"],
                "title": draft_seed,
                "requirements": planned_brief,
                "rawRequest": draft_raw_request,
                "manualOutline": True,
            }
        },
    )
    yield _sse_format(trace)
    yield _sse_format({"type": "checkpoint", "checkpoint": checkpoint})
    yield _sse_format(
        _tool_action(
            "note_draft_tool",
            "open_draft_workspace",
            {
                "seed": draft_seed,
                "rawRequest": draft_raw_request,
                "draftRequest": draft_request,
                **source_reference,
                "manualOutline": True,
                "draftBrief": {"title": draft_seed, "requirements": planned_brief, "rawRequest": draft_raw_request},
                "checkpointId": checkpoint["id"],
                "checkpoint": checkpoint,
                "runtime": draft_runtime,
            },
            answer,
        )
    )
    yield _sse_format(_choice_delta(answer))
    if memory_enabled:
        await _auto_save_memory_from_question(
            user.id, payload.question, await _memory_history(user.id, run_id),
        )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def handle_edit_preview(
    page_state, user, session_id, run_id, intent, payload, route_step_id, memory_enabled,
):
    edit_runtime = "database"
    if not page_state or not page_state.currentNoteId:
        answer = "请先打开一篇正式笔记，再让我生成修改预览。"
        yield _sse_format(_choice_delta(answer))
        await _finish_action(
            user_id=user.id,
            session_id=session_id,
            run_id=run_id,
            status="completed",
            answer=answer,
        )
        yield _sse_format(_agent_done_event(session_id, run_id, "completed"))
        yield "data: [DONE]\n\n"
        return

    answer = "我正在生成修改预览，不会直接改正式笔记。"
    checkpoint = await _create_checkpoint(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        intent=intent,
        checkpoint_type="edit_preview",
        payload={
            "noteId": page_state.currentNoteId,
            "instruction": payload.question,
            "selectedText": page_state.selectedText,
            "contextSectionId": page_state.currentSectionId,
            "targetType": _infer_edit_target_type(payload.question),
            "runtime": edit_runtime,
        },
    )
    trace = await _complete_tool_only_run(
        user_id=user.id,
        session_id=session_id,
        run_id=run_id,
        route_step_id=route_step_id,
        tool_name="note_edit_tool",
        action="create_preview",
        answer=answer,
        input_summary=payload.question,
        output_summary="创建 AI 修改预览",
        metadata={"noteId": page_state.currentNoteId, "runtime": edit_runtime},
    )
    yield _sse_format(trace)
    yield _sse_format({"type": "checkpoint", "checkpoint": checkpoint})
    yield _sse_format(
        _tool_action(
            "note_edit_tool",
            "create_preview",
            {
                "noteId": page_state.currentNoteId,
                "instruction": payload.question,
                "selectedText": page_state.selectedText,
                "contextSectionId": page_state.currentSectionId,
                "targetType": _infer_edit_target_type(payload.question),
                "checkpointId": checkpoint["id"],
                "runtime": edit_runtime,
            },
            answer,
        )
    )
    yield _sse_format(_choice_delta(answer))
    if memory_enabled:
        await _auto_save_memory_from_question(
            user.id, payload.question, await _memory_history(user.id, run_id),
        )
    yield _sse_format(
        {
            "type": "agent_done",
            "sessionId": session_id,
            "runId": run_id,
            "status": "completed",
        }
    )
    yield "data: [DONE]\n\n"
    return


async def chat(payload: AgentChatPayload, user: CurrentUser, *, run_state: dict | None = None):
    if run_state is None:
        payload = _prepare_chat_payload(payload)
        run_state = await _start_agent_run(payload, user.id, "planning")
    page_state_dict = _page_state_dict(payload.pageState) or {}
    session_id = run_state["session_id"]
    run_id = run_state["run_id"]
    route_step_id = run_state["route_step_id"]
    requested_draft_id = payload.pageState.activeDraftId if payload.pageState else None

    try:
        if payload.mode == "chat" and payload.sessionId == session_id and not payload.retryAnswerOnly:
            _, bound_draft = await _bound_draft(user.id, session_id, requested_draft_id)
            if bound_draft:
                page_state_dict.update(boundDraftId=bound_draft.id, boundDraftTitle=bound_draft.title)
        async with postgres_checkpointer() as saver:
            waiting = bool(payload.sessionId) and await graph_waiting_for_clarification(
                checkpointer=saver,
                thread_id=session_id,
            )
            turn_state = await invoke_turn_graph(
                None
                if waiting
                else new_turn_state(
                    user_id=user.id,
                    session_id=session_id,
                    question=payload.question,
                    mode=payload.mode,
                    history=[item.model_dump() for item in payload.history],
                    page_state=page_state_dict,
                ),
                checkpointer=saver,
                thread_id=session_id,
                resume=payload.question if waiting else None,
            )
    except Exception as exc:
        log_failure(logger, "turn_planning_failed")
        answer = public_error_message(exc)
        await _update_agent_run_intent(
            user_id=user.id,
            run_id=run_id,
            step_id=route_step_id,
            intent="unknown",
        )
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent="unknown",
            answer=answer,
            status="failed",
        )

    raw_plan = turn_state.get("turn_plan") or {}
    turn_plan = TurnPlan.model_validate(raw_plan) if raw_plan else None
    if turn_state.get("status") == "cancelled":
        intent = turn_plan.primary_intent.value if turn_plan else "unknown"
        await _update_agent_run_intent(
            user_id=user.id,
            run_id=run_id,
            step_id=route_step_id,
            intent=intent,
        )
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent=intent,
            answer="已取消本次请求。",
            turn_plan=turn_plan,
        )
    if "__interrupt__" in turn_state or turn_state.get("status") == "select_note":
        answer = (
            str(turn_state.get("clarification_question") or "").strip()
            or "还缺少一些必要信息，可以再具体说明一下吗？"
        )
        intent = turn_plan.primary_intent.value if turn_plan else "unknown"
        await _update_agent_run_intent(
            user_id=user.id,
            run_id=run_id,
            step_id=route_step_id,
            intent=intent,
        )
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent=intent,
            answer=answer,
            turn_plan=turn_plan,
        )

    if turn_plan is None or turn_state.get("status") == "failed":
        answer = str(turn_state.get("error_message") or "意图识别失败，请再说具体一点。")
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent="unknown",
            answer=answer,
            status="failed",
        )

    if turn_plan.primary_intent == PrimaryIntent.UNKNOWN:
        answer = (
            str(turn_state.get("clarification_question") or "").strip()
            or "我还没确定你想让我做什么，可以再具体说明一下吗？"
        )
        await _update_agent_run_intent(
            user_id=user.id,
            run_id=run_id,
            step_id=route_step_id,
            intent="unknown",
        )
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent="unknown",
            answer=answer,
            turn_plan=turn_plan,
        )

    context_plan = _context_plan_from_turn_plan(turn_plan)
    force_note_answer = ContextSource.KNOWLEDGE_BASE in turn_plan.context_sources
    intent = context_plan.primary_intent
    blocked_retry = payload.retryAnswerOnly and intent not in {"general_chat", "note_search", "note_context_qa"}
    requested = payload.memoryEnabled and payload.mode != "ask_notes" and not force_note_answer
    memory_enabled = not blocked_retry and await _effective_memory_enabled(user.id, requested)
    await _update_agent_run_intent(
        user_id=user.id,
        run_id=run_id,
        step_id=route_step_id,
        intent=intent,
        memory_enabled=memory_enabled,
    )
    # A retry may produce an answer, but must never replay a writing or memory
    # operation, even if the planner changes its classification on this attempt.
    if blocked_retry:
        return _terminal_turn_response(
            user_id=user.id,
            run_state=run_state,
            intent=intent,
            answer="这次请求涉及笔记或记忆操作，请回到对应任务继续。",
            status="failed",
        )
    active_checkpoint = await _checkpoint_for_plan(user.id, payload.sessionId, intent)

    draft_source_id = None
    if intent == "note_draft_create":
        source_title = turn_plan.intent_parameters.source_note_title
        current_note_id = (page_state_dict or {}).get("currentNoteId")
        if source_title or (current_note_id and ContextSource.CURRENT_NOTE in turn_plan.context_sources):
            source_started = time.perf_counter()
            async with AsyncSessionLocal() as db:
                notes = NoteRepository(db)
                if source_title:
                    if source_title.casefold() in payload.question.casefold():
                        matches = await notes.match_active_titles(user.id, source_title)
                        short_title = source_title.removesuffix("笔记").strip()
                        if not matches and short_title and short_title != source_title:
                            matches = await notes.match_active_titles(user.id, short_title)
                        exact = [note_id for note_id, title in matches if title.casefold() == source_title.casefold()]
                        if len(exact) == 1:
                            draft_source_id = exact[0]
                        elif len(matches) == 1:
                            draft_source_id = matches[0][0]
                else:
                    source_note = await notes.get_active(user.id, current_note_id)
                    if source_note:
                        draft_source_id = source_note.id
            link = DraftRunLink(user.id, run_id, session_id, run_state.get("trace_id") or run_id)
            async with draft_stage(link, "select_source_note", started=source_started, sourceNoteId=draft_source_id) as trace:
                if not draft_source_id:
                    trace["errorType"] = "SourceNotResolved"
            if not draft_source_id:
                return _terminal_turn_response(
                    user_id=user.id, run_state=run_state, intent=intent, turn_plan=turn_plan,
                    answer="还不能确定用哪篇笔记。请给出完整标题，或者打开那篇笔记后说「根据当前笔记整理一篇新笔记」。",
                )

    if intent in {"general_chat", "note_search", "note_context_qa"}:
        return _langgraph_response(
            payload=payload,
            user_id=user.id,
            intent=intent,
            run_state=run_state,
            turn_plan=turn_plan,
            memory_enabled=memory_enabled,
        )

    async def _stream_impl():
        answer_parts: list[str] = []
        context_mode: Optional[str] = None
        sources: list[dict] = []

        yield _sse_format(
            {
                "type": "agent_session",
                "memoryEnabled": memory_enabled,
                "sessionId": session_id,
                "runId": run_id,
                "intent": intent,
            }
        )

        try:
            planner_trace = await _record_tool_trace(
                user_id=user.id,
                run_id=run_id,
                step_id=route_step_id,
                tool_name="response_mode",
                action=payload.mode,
                status="success",
                duration_ms=0,
                input_summary=payload.question,
                output_summary="全库搜索" if force_note_answer else f"对话模式：{intent}",
                metadata={"mode": payload.mode, "intent": intent, "contextPlan": context_plan.to_metadata(), "silent": True},
            )
            yield _sse_format(planner_trace)

            selected_text = (payload.pageState.selectedText if payload.pageState else "").strip()
            document_title = "用户明确附带的文字" if selected_text and not force_note_answer else ""
            document_content = selected_text if selected_text and not force_note_answer else ""
            memory_context = ""
            page_state = payload.pageState

            if memory_enabled and context_plan.context_plan.get("read_user_memory"):
                started = time.perf_counter()
                memory_plan = memory_read_plan_from_turn_plan(
                    turn_plan,
                    question=payload.question,
                )
                _, context_memories = await _query_memories_for_agent(
                    user.id,
                    payload.question,
                    payload.history,
                    read_plan=memory_plan,
                )
                memory_context = _memory_context_from_records(context_memories)
                trace = await _record_tool_trace(
                    user_id=user.id,
                    run_id=run_id,
                    step_id=route_step_id,
                    tool_name="memory_tool",
                    action="build_context",
                    status="success",
                    duration_ms=int((time.perf_counter() - started) * 1000),
                    input_summary=payload.question,
                    output_summary="已读取相关个人资料" if memory_context else "本轮不需要个人资料",
                    metadata={
                        "enabled": True,
                        "silent": True,
                        "plannerConfidence": turn_plan.confidence,
                        "singleTurnPlan": True,
                    },
                )
                yield _sse_format(trace)

            if intent in {"confirm_action", "cancel_action", "note_edit_revise"}:
                async with aclosing(handle_checkpoint_action(
                    active_checkpoint, intent, page_state, user, session_id, run_id, route_step_id,
                    payload, memory_enabled,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "resume_work":
                async with aclosing(handle_resume(
                    active_checkpoint, user, session_id, run_id, route_step_id, payload,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "history_recall":
                async with aclosing(handle_history(
                    user, payload, run_id, route_step_id, answer_parts, intent, session_id,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "memory_manage":
                async with aclosing(handle_memory(
                    memory_enabled, user, run_id, route_step_id, payload, session_id, context_plan,
                    turn_plan, intent,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "clarify" or context_plan.should_ask_clarification:
                async with aclosing(handle_clarification(
                    context_plan, user, session_id, run_id,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "note_draft_continue":
                async with aclosing(handle_draft_continue(
                    user, session_id, page_state_dict, run_id, turn_plan, route_step_id, payload,
                    memory_enabled,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "note_draft_create":
                async with aclosing(handle_draft_create(
                    context_plan, payload, draft_source_id, user, session_id, run_id, intent,
                    route_step_id, memory_enabled,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "note_edit_create":
                async with aclosing(handle_edit_preview(
                    page_state, user, session_id, run_id, intent, payload, route_step_id, memory_enabled,
                )) as frames:
                    async for frame in frames:
                        yield frame
                return

            if intent == "note_search":
                started = time.perf_counter()
                context = await configured_rag_service().retrieve(
                    RagRequest(user_id=user.id, question=payload.question)
                )
                document_title = "NoteFlow 本地笔记库"
                document_content = context.context_text
                context_mode = context.context_mode
                sources = context.sources
                trace = await _record_tool_trace(
                    user_id=user.id,
                    run_id=run_id,
                    step_id=route_step_id,
                    tool_name="note_library_tool",
                    action="search_notes",
                    status="success",
                    duration_ms=int((time.perf_counter() - started) * 1000),
                    input_summary=payload.question,
                    output_summary=f"找到 {len(sources)} 个片段",
                    metadata={"contextMode": context_mode, "sourceCount": len(sources)},
                )
                yield _sse_format(trace)
                yield _sse_format(
                    {
                        "type": "context",
                        "contextMode": context_mode,
                        "sources": sources,
                    }
                )
            chat_req = ChatRequest(
                question=payload.question,
                documentTitle=document_title,
                documentContent=document_content,
                memoryContext=memory_context,
                history=[ChatMessage(role=m.role, text=m.text) for m in payload.history],
                maxTokens=payload.maxTokens,
                temperature=payload.temperature,
                strictNoteAnswer=force_note_answer,
            )

            started = time.perf_counter()
            try:
                async with aclosing(stream_chat(chat_req)) as chunks:
                    async for chunk in chunks:
                        choice = (chunk.get("choices") or [{}])[0]
                        delta = ((choice.get("delta") or {}).get("content")) or ""
                        if delta:
                            answer_parts.append(delta)
                        yield _sse_format(chunk)
            except ValueError as e:
                if "not configured" not in str(e).lower():
                    raise
                fallback = (
                    _note_sources_fallback(sources)
                    if force_note_answer
                    else "AI 服务暂未配置 DeepSeek API Key，但本次 Agent 运行记录、上下文和工具轨迹已经生成。"
                )
                answer_parts.append(fallback)
                yield _sse_format(_choice_delta(fallback))

            answer = "".join(answer_parts).strip()
            trace = await _record_tool_trace(
                user_id=user.id,
                run_id=run_id,
                step_id=route_step_id,
                tool_name="ai_chat",
                action="stream_answer",
                status="success",
                duration_ms=int((time.perf_counter() - started) * 1000),
                input_summary=payload.question,
                output_summary=f"生成 {len(answer)} 个字符",
                metadata={"intent": intent},
            )
            yield _sse_format(trace)
            await _finish_action(
                user_id=user.id,
                session_id=session_id,
                run_id=run_id,
                status="completed",
                answer=answer,
                context_mode=context_mode,
                sources=sources,
            )
            yield _sse_format(
                {
                    "type": "agent_done",
                    "sessionId": session_id,
                    "runId": run_id,
                    "status": "completed",
                }
            )
        except RunStopped:
            yield _sse_format(_agent_done_event(session_id, run_id, "cancelled"))
        except Exception as e:
            log_failure(logger, "chat_failed", run_id=run_id, intent=intent)
            error_text = _public_error_message(e)
            trace = await _record_tool_trace(
                user_id=user.id,
                run_id=run_id,
                step_id=route_step_id,
                tool_name="agent_runtime",
                action="chat",
                status="failed",
                duration_ms=0,
                input_summary=payload.question,
                output_summary=error_text,
                metadata={"intent": intent},
            )
            yield _sse_format(trace)
            await _finish_agent_run(
                user_id=user.id,
                session_id=session_id,
                run_id=run_id,
                status="failed",
                answer=error_text,
                context_mode=context_mode,
                sources=sources,
                error_message=error_text,
            )
            yield _sse_format(_agent_error_event(session_id, run_id, error_text))
            yield _sse_format(_choice_delta(error_text))
            yield _sse_format(_agent_done_event(session_id, run_id, "failed"))

        yield "data: [DONE]\n\n"

    async def _stream():
        with trace_scope(
            trace_id=run_state.get("trace_id") or "",
            session_id=session_id,
            run_id=run_id,
            node="agent_stream",
        ):
            async with aclosing(_stream_impl()) as frames:
                async for frame in frames:
                    yield frame

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream; charset=utf-8",
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )
