from __future__ import annotations

import asyncio
import hashlib
import time

from app.config import cfg
from app.database import AsyncSessionLocal
from sqlalchemy import select, or_, func
from app.models.db import RagQueryLog, Note, RagIndexState
from app.observability.context import current_trace
from app.rag.service import RagRequest, RagResult, unavailable_answer
from app.rag.pipeline.context import build_context, citation_to_dict
from app.rag.pipeline.reranker import rerank_with_fallback
from app.rag.pipeline.retrieval import retrieve_candidates, current_candidates, published, literal_terms
from app.services.observability import record_metric
from app.utils import random_id


async def _unpublished_note(request, plan):
    # Only inspect the requested note, or unpublished notes matching one of
    # the same literal terms used by retrieval. Never expose a library body.
    status = func.coalesce(RagIndexState.status, "pending")
    stmt = (select(status).select_from(Note)
            .outerjoin(RagIndexState, (RagIndexState.note_id == Note.id)
                       & (RagIndexState.user_id == Note.user_id))
            .where(Note.user_id == request.user_id, Note.deleted_at.is_(None),
                   or_(status != "indexed", RagIndexState.published_revision.is_(None),
                       RagIndexState.published_profile.is_(None), *(~condition for condition in published()))))
    if request.note_id:
        stmt = stmt.where(Note.id == request.note_id).add_columns(
            func.substr(Note.content, 1, 800 if request.limit_note_excerpts else 2400))
    else:
        terms = literal_terms(plan)
        if not terms:
            return None, ""
        stmt = stmt.where(or_(*(column.icontains(term, autoescape=True)
                               for column in (Note.title, Note.content) for term in terms)))
    async with AsyncSessionLocal() as session:
        row = (await session.execute(stmt.limit(1))).first()
        if row:
            return row[0], (row[1] or "") if request.note_id else ""
    return None, ""


async def retrieval_outcome(request, retrieval, rerank_trace, citations):
    """Use the same coverage rules for the chat API and the fixed evaluation."""
    reasons = [f"{name}_{info['status']}" for name, info in retrieval.trace.get("channels", {}).items()
               if info.get("status") in ("timeout", "failed")]
    if rerank_trace.get("fallback"):
        reasons.append("reranker_" + rerank_trace["status"])
    if citations:
        return ("degraded" if reasons else "matched"), tuple(reasons), ""
    excerpt = ""
    try:
        async with asyncio.timeout(cfg.RAG_CHANNEL_TIMEOUT_MS / 1000):
            state, excerpt = await _unpublished_note(request, retrieval.query_plan)
    except TimeoutError:
        state = None
        reasons.append("index_check_timeout")
    if state == "failed":
        reasons.append("index_failed")
    elif state:
        reasons.append("index_pending")
        return "index_pending", tuple(reasons), excerpt
    elif retrieval.candidates:
        # A note changed after ranking or every candidate was dropped.
        reasons.append("no_valid_citation")
    return ("degraded" if reasons else "no_match"), tuple(reasons), ""


class LlamaIndexRagService:
    """Production RAG facade backed by NoteFlow-owned, versioned storage."""

    async def retrieve(self, request: RagRequest) -> RagResult:
        transient_context: list[str] = []
        if request.selected_text.strip():
            transient_context.append(f"用户当前选中的正文：\n{request.selected_text.strip()}")
        if request.unsaved_content.strip():
            transient_context.append(f"当前编辑器尚未保存的正文：\n{request.unsaved_content.strip()}")
        if transient_context:
            return RagResult(
                context_mode="editor_transient",
                context_text="\n\n".join(transient_context),
                sources=[],
            )

        started = time.perf_counter()
        retrieval = await retrieve_candidates(
            request.user_id,
            request.question,
            note_id=request.note_id,
        )
        reranked, rerank_trace = await rerank_with_fallback(
            request.question,
            retrieval.candidates,
            limit=8,
        )
        reranked = await current_candidates(request.user_id, reranked)
        context = build_context(
            request.question,
            reranked,
            top_k=3 if request.limit_note_excerpts else None,
            max_excerpt_chars=800 if request.limit_note_excerpts else None,
        )
        sources = [citation_to_dict(citation) for citation in context.citations]
        status, reasons, excerpt = await retrieval_outcome(request, retrieval, rerank_trace, sources)
        context_text = context.text
        if not sources and status != "no_match":
            context_text = unavailable_answer(status, reasons)
            if excerpt:
                context_text += "\n仅可根据以下当前笔记已保存的正文片段核对，不得生成引用。\n" + excerpt
        # Keep operational metrics only. The query plan includes the original
        # question, extracted terms and paraphrases.
        trace = {key: retrieval.trace[key] for key in
                 ("provider", "permissionFilter", "channels", "rrf", "cache") if key in retrieval.trace}
        trace.update({"retrievalStatus": status, "retrievalReasons": list(reasons),
                      "reranker": rerank_trace, "context": {
            "citationCount": len(context.citations),
            "tokenCount": context.token_count,
            "droppedCount": context.dropped_count,
        }})
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        active_trace = current_trace()
        async with AsyncSessionLocal() as session:
            session.add(
                RagQueryLog(
                    id=random_id(),
                    user_id=request.user_id,
                    query_hash=hashlib.sha256(request.question.encode()).hexdigest(),
                    query_preview=None,
                    provider="llamaindex",
                    mode="rag_v2_hybrid",
                    candidate_count=len(retrieval.candidates),
                    result_count=len(sources),
                    latency_ms=elapsed_ms,
                    trace_id=active_trace.trace_id or None,
                    run_id=active_trace.run_id or None,
                    metrics=trace,
                )
            )
            await session.commit()
        record_metric("rag_v2", "retrieve", duration_ms=elapsed_ms)
        return RagResult(
            context_mode="rag_v2_note" if request.note_id else "rag_v2_library",
            context_text=context_text, retrieval_status=status, retrieval_reasons=reasons,
            sources=sources,
        )
