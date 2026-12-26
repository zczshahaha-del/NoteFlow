from __future__ import annotations

import hashlib
import time

from app.database import AsyncSessionLocal
from sqlalchemy import select, or_, func
from app.models.db import RagQueryLog, Note, RagIndexState
from app.observability.context import current_trace
from app.rag.service import RagRequest, RagResult
from app.rag.pipeline.context import build_context, citation_to_dict
from app.rag.pipeline.reranker import rerank_with_fallback
from app.rag.pipeline.retrieval import retrieve_candidates, current_candidates, published
from app.services.observability import record_metric
from app.utils import random_id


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
        fallback = ""
        if not reranked:
            stmt = (select(Note.id).outerjoin(RagIndexState, RagIndexState.note_id == Note.id)
                    .where(Note.user_id == request.user_id, Note.deleted_at.is_(None),
                           or_(RagIndexState.published_revision.is_(None),
                               RagIndexState.published_profile.is_(None),
                               *(~condition for condition in published()))).limit(1))
            async with AsyncSessionLocal() as session:
                if request.note_id:
                    fallback = await session.scalar(stmt.where(Note.id == request.note_id).with_only_columns(
                        func.substr(Note.content, 1, 800 if request.limit_note_excerpts else 2400))) or ""
                elif (await session.scalar(stmt) or any(v.get("status") == "timeout"
                      for v in retrieval.trace.get("channels", {}).values())):
                    fallback = "部分笔记还在更新，请稍后重试。请勿推断库中没有相关内容。"
        context = build_context(
            request.question,
            reranked,
            top_k=3 if request.limit_note_excerpts else None,
            max_excerpt_chars=800 if request.limit_note_excerpts else None,
        )
        sources = [citation_to_dict(citation) for citation in context.citations]
        # Keep operational metrics only. The query plan includes the original
        # question, extracted terms and paraphrases.
        trace = {key: retrieval.trace[key] for key in
                 ("provider", "permissionFilter", "channels", "rrf", "cache") if key in retrieval.trace}
        trace.update({"reranker": rerank_trace, "context": {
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
            context_text=context.text or fallback,
            sources=sources,
        )
