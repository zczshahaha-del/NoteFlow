from __future__ import annotations

import asyncio
import hashlib
import re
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


def _coverage_terms(question: str) -> list[str] | None:
    """None means an ordinary query. An empty list asks for the whole library."""
    text = question.lower()
    if not re.search(r"列全|所有(?!权|者)|全部|每一篇|一篇不漏|(?<![.\w])(?:all|every)\s", text):
        return None
    if not re.search(r"列全|列出|列举|查找|找出|搜索|汇总|整理|总结|一篇不漏|笔记|文档|知识库|"
                     r"\b(?:list|find|show|summarize|notes?)\b", text):
        return None
    # Remove the enumeration instruction itself: a pending note containing
    # “包含” or “笔记” is not evidence that it covers the requested topic.
    subject = re.sub(
        r"列全|列出|列举|查找|找出|搜索|汇总|整理|总结|所有(?!权|者)|全部|每一篇|一篇不漏|"
        r"包含|关于|提到|有关|相关|笔记|文档|内容|知识库|请|帮我|我的|"
        r"\b(?:list|find|show|summarize|all|every|my|notes?|about|containing|the)\b", " ", text,
    )
    terms = [term.strip("的") for term in re.findall(r"[\w+#-]+", subject)]
    return list(dict.fromkeys(term for term in terms if len(term) >= 2))[:5]


async def _unpublished_note(request, plan, coverage=None):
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
        terms = literal_terms(plan) if coverage is None else coverage
        if terms:
            stmt = stmt.where(or_(*(column.icontains(term, autoescape=True)
                                   for column in (Note.title, Note.content) for term in terms)))
        elif coverage is None:
            return None, ""
    async with AsyncSessionLocal() as session:
        row = (await session.execute(stmt.limit(1))).first()
        if row:
            return row[0], (row[1] or "") if request.note_id else ""
    return None, ""


async def retrieval_outcome(request, retrieval, rerank_trace, citations, coverage=None):
    """Use the same coverage rules for the chat API and the fixed evaluation."""
    reasons = [f"{name}_{info['status']}" for name, info in retrieval.trace.get("channels", {}).items()
               if info.get("status") in ("timeout", "failed")]
    if rerank_trace.get("fallback"):
        reasons.append("reranker_" + rerank_trace["status"])
    if citations and coverage is None:
        return ("degraded" if reasons else "matched"), tuple(reasons), ""
    excerpt = ""
    try:
        async with asyncio.timeout(cfg.RAG_CHANNEL_TIMEOUT_MS / 1000):
            state, excerpt = await _unpublished_note(request, retrieval.query_plan, coverage)
    except TimeoutError:
        state = None
        reasons.append("index_check_timeout")
    if state == "failed":
        reasons.append("index_failed")
    elif state:
        reasons.append("index_pending")
        if not citations:
            return "index_pending", tuple(reasons), excerpt
    if citations:
        return ("degraded" if reasons else "matched"), tuple(reasons), ""
    if not state and retrieval.candidates:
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
        # Use the topic on both sides of the publication boundary. Otherwise
        # "包含" alone can turn an unrelated pending note into a citation later.
        coverage = None if request.note_id else _coverage_terms(request.question)
        search_query = " ".join(coverage) if coverage else request.question
        retrieval = await retrieve_candidates(
            request.user_id,
            search_query,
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
        status, reasons, excerpt = await retrieval_outcome(request, retrieval, rerank_trace, sources, coverage)
        context_text = context.text
        if sources and "index_pending" in reasons:
            context_text = "部分相关笔记仍在索引。仅根据已有来源回答，不要声称已列全。\n" + context_text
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
