from __future__ import annotations

import json
from datetime import datetime
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from app.database import AsyncSessionLocal
from app.config import cfg
from app.deps import CurrentUser, get_current_user, redis_rate_limit
from app.services.directory import fits_category_depth, lock_directory, visible_parents
from app.services.library_limits import MAX_CATEGORY_DEPTH, NoteBody, NoteTags, RecordId
from app.models.db import Note, NoteCategory, NoteIndexJob, NoteSection, NoteVersion
from app.repositories.index_jobs import IndexJobRepository
from app.repositories.notes import NoteRepository
from app.services.markdown_index import index_note_now
from app.services.note_write import (
    NoteChanges, NoteWriteError, apply_note_changes, check_note_version, clean_note_title as _clean_title,
    content_hash as _content_hash, lock_writable_note, replace_note_content,
)
from app.services.note_library import (
    build_note_context,
    hybrid_search_notes,
    literal_search_notes,
    list_related_notes,
    read_note_sections,
    source_to_dict,
    understand_literal_search_query,
    understand_note_query,
)
from app.rag.evaluation import RagEvalCase, build_auto_rag_eval_cases, run_rag_eval
from app.utils import random_id

router = APIRouter(tags=["notes"])


class CategoryPayload(BaseModel):
    id: Optional[RecordId] = None
    name: str = "新建文件夹"
    parentId: Optional[str] = None
    sortOrder: int = 0


class NotePayload(BaseModel):
    id: Optional[RecordId] = None
    title: str = "未命名笔记"
    categoryId: Optional[str] = None
    summary: Optional[str] = None
    tags: NoteTags = Field(default_factory=list)
    content: NoteBody = ""
    isPinned: bool = False
    isFavorite: bool = False
    idempotencyKey: Optional[str] = None


class NoteUpdatePayload(BaseModel):
    title: Optional[str] = None
    categoryId: Optional[str] = None
    summary: Optional[str] = None
    tags: Optional[NoteTags] = None
    content: Optional[NoteBody] = None
    isPinned: Optional[bool] = None
    isFavorite: Optional[bool] = None
    indexStatus: Optional[str] = None
    source: str = Field(default="manual_edit", max_length=50)
    changeSummary: Optional[str] = None
    expectedUpdatedAt: Optional[str] = None
    expectedContentHash: Optional[str] = None


class RestoreVersionPayload(BaseModel):
    expectedContentHash: str = Field(min_length=1)


class ReindexPayload(BaseModel):
    reason: str = "manual"


class RagV2ReindexPayload(BaseModel):
    noteId: Optional[str] = None
    force: bool = False
    limit: int = 500


class NoteSearchPayload(BaseModel):
    query: str
    noteId: Optional[str] = None
    limit: int = 8
    mode: Literal["hybrid", "literal"] = "hybrid"
    scope: Literal["all", "title", "content"] = "all"


class RagEvalCasePayload(BaseModel):
    id: Optional[str] = None
    query: str
    noteId: Optional[str] = None
    expectedNoteIds: list[str] = Field(default_factory=list)
    expectedSectionIds: list[str] = Field(default_factory=list)
    expectedChunkIds: list[str] = Field(default_factory=list)
    expectedKeywords: list[str] = Field(default_factory=list)


class RagEvalPayload(BaseModel):
    cases: list[RagEvalCasePayload] = Field(default_factory=list)
    limit: int = 8
    successAt: int = 5
    keywordThreshold: float = 0.6


class RagEvalAutoPayload(BaseModel):
    caseLimit: int = 20
    resultLimit: int = 8
    successAt: int = 5
    keywordThreshold: float = 0.6


class NoteContextPayload(BaseModel):
    question: str
    selectedText: str = ""
    unsavedContent: str = ""
    currentSectionId: Optional[str] = None
    currentNoteId: Optional[str] = None


class ReadSectionsPayload(BaseModel):
    sectionIds: Optional[list[str]] = None


def _now() -> datetime:
    return datetime.utcnow()


def _clean_category_name(value: str) -> str:
    name = value.strip().removesuffix(".md").strip()
    return name[:100] or "新建文件夹"


def _dt(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value else None


def _category_out(category: NoteCategory) -> dict:
    return {
        "id": category.id,
        "name": category.name,
        "parentId": category.parent_id,
        "sortOrder": category.sort_order,
        "createdAt": _dt(category.created_at),
        "updatedAt": _dt(category.updated_at),
        "deletedAt": _dt(category.deleted_at),
    }


def _note_out(note: Note, *, include_content: bool = True) -> dict:
    result = {
        "id": note.id,
        "title": note.title,
        "categoryId": note.category_id,
        "summary": note.summary,
        "tags": note.tags or [],
        "isPinned": note.is_pinned,
        "isFavorite": note.is_favorite,
        "indexStatus": note.index_status,
        "createdAt": _dt(note.created_at),
        "updatedAt": _dt(note.updated_at),
        "deletedAt": _dt(note.deleted_at),
    }
    if include_content:
        result.update(content=note.content or "", contentHash=_content_hash(note.content or ""))
    return result


def _version_out(version: NoteVersion, *, detail: bool = False) -> dict:
    return {
        "id": version.id,
        "noteId": version.note_id,
        "title": version.title,
        **({"content": version.content} if detail else {}),
        "changeSummary": version.change_summary,
        "source": version.source,
        "createdAt": _dt(version.created_at),
    }


def _section_out(section: NoteSection) -> dict:
    return {
        "id": section.id,
        "noteId": section.note_id,
        "parentId": section.parent_id,
        "title": section.title,
        "level": section.level,
        "sortOrder": section.sort_order,
        "content": section.content,
        "tokenCount": section.token_count,
        "contentHash": section.content_hash,
        "createdAt": _dt(section.created_at),
    }


def _index_job_out(job: NoteIndexJob) -> dict:
    return {
        "id": job.id,
        "noteId": job.note_id,
        "status": job.status,
        "errorMessage": job.error_message,
        "stats": job.stats or {},
        "retryCount": job.retry_count or 0,
        "maxRetries": job.max_retries or 0,
        "nextAttemptAt": _dt(job.next_attempt_at),
        "createdAt": _dt(job.created_at),
        "startedAt": _dt(job.started_at),
        "finishedAt": _dt(job.finished_at),
        "sourceVersion": job.source_version,
        "parserVersion": job.parser_version,
        "chunkerVersion": job.chunker_version,
        "embeddingVersion": job.embedding_version,
        "graphVersion": job.graph_version,
    }


async def _ensure_category(session, user_id: str, category_id: Optional[str]):
    if not category_id:
        return
    if await NoteRepository(session).get_category(user_id, category_id) is None:
        raise HTTPException(status_code=404, detail="category not found")


async def _get_note(
    session, user_id: str, note_id: str, *, include_deleted: bool = False, for_update: bool = False
) -> Note:
    note = await NoteRepository(session).get(user_id, note_id, include_deleted=include_deleted, for_update=for_update)
    if note is None:
        raise HTTPException(status_code=404, detail="note not found")
    return note


async def _commit_note(session, note: Note) -> dict:
    await session.flush()
    await session.refresh(note)
    # Read this write's revision before another transaction can change the note.
    result = _note_out(note)
    await session.commit()
    return result


async def _get_category(
    session,
    user_id: str,
    category_id: str,
    include_deleted: bool = False,
) -> NoteCategory:
    category = await NoteRepository(session).get_category(
        user_id,
        category_id,
        include_deleted=include_deleted,
    )
    if category is None:
        raise HTTPException(status_code=404, detail="category not found")
    return category


async def _descendant_category_ids(session, user_id: str, category_id: str) -> set[str]:
    return await NoteRepository(session).descendant_category_ids(user_id, category_id)


@router.get("/categories")
async def list_categories(
    includeDeleted: bool = Query(False),
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        if session.bind.dialect.name == "postgresql":
            await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        repo = NoteRepository(session)
        version = await repo.catalog_version(user.id)
        categories = await repo.list_categories(user.id, include_deleted=includeDeleted)
        parents, preview = visible_parents(categories)
        return {"categories": [{**_category_out(c), "parentId": parents[c.id]} for c in categories],
                "repairPreview": preview, "catalogVersion": version}


@router.post("/categories")
async def create_category(
    payload: CategoryPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        await lock_directory(session, user.id)
        await _ensure_category(session, user.id, payload.parentId)
        if payload.parentId and not await fits_category_depth(session, user.id, payload.parentId):
            raise HTTPException(422, f"目录最多支持 {MAX_CATEGORY_DEPTH} 层。")
        category = NoteCategory(
            id=(payload.id or random_id())[:64],
            user_id=user.id,
            name=_clean_category_name(payload.name),
            parent_id=payload.parentId or None,
            sort_order=payload.sortOrder,
        )
        session.add(category)
        await session.commit()
        await session.refresh(category)
        return {"category": _category_out(category)}


@router.put("/categories/{category_id}")
async def update_category(
    category_id: str,
    payload: CategoryPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        await lock_directory(session, user.id)
        category = await _get_category(session, user.id, category_id)
        parent_provided = "parentId" in payload.model_fields_set
        next_parent_id = payload.parentId if parent_provided else category.parent_id
        if next_parent_id == category.id:
            raise HTTPException(status_code=400, detail="category cannot be its own parent")
        if next_parent_id:
            await _ensure_category(session, user.id, next_parent_id)
            descendants = await _descendant_category_ids(session, user.id, category.id)
            if next_parent_id in descendants:
                raise HTTPException(status_code=400, detail="cannot move category into descendant")

        if "name" in payload.model_fields_set:
            category.name = _clean_category_name(payload.name)
        if parent_provided:
            if next_parent_id and next_parent_id != category.parent_id and not await fits_category_depth(
                session, user.id, next_parent_id, category.id
            ):
                raise HTTPException(422, f"移动后目录将超过 {MAX_CATEGORY_DEPTH} 层。")
            category.parent_id = payload.parentId or None
        if "sortOrder" in payload.model_fields_set:
            category.sort_order = payload.sortOrder
        await session.commit()
        await session.refresh(category)
        return {"category": _category_out(category)}


@router.delete("/categories/{category_id}")
async def delete_category(
    category_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        await lock_directory(session, user.id)
        category = await _get_category(session, user.id, category_id)
        ids = await _descendant_category_ids(session, user.id, category_id)
        if category.parent_id in ids:
            raise HTTPException(409, "目录关系异常，请先将该目录移动到根目录再删除。")
        deleted_at = _now()
        await NoteRepository(session).soft_delete_categories_and_notes(user.id, ids, deleted_at)
        await session.commit()
        return {"ok": True, "deletedCategoryIds": sorted(ids)}


@router.get("/notes")
async def list_notes(
    includeDeleted: bool = Query(False),
    user: CurrentUser = Depends(get_current_user),
    includeContent: bool = True,
    scope: Literal["active", "trash"] | None = None,
    limit: int | None = None,
    cursor: str | None = None,
    catalogVersion: str | None = None,
):
    async with AsyncSessionLocal() as session:
        if scope is not None or limit is not None or cursor is not None or catalogVersion is not None:
            from app.services.note_pages import page, SnapshotChanged
            if (limit is not None and not 1 <= limit <= 500) or includeDeleted:
                raise HTTPException(400, "invalid page options")
            await session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
            try:
                return await page(NoteRepository(session), user.id, scope or "active", limit or 200,
                                  cursor, includeContent, _note_out, _category_out, catalogVersion)
            except ValueError:
                raise HTTPException(400, "invalid cursor")
            except SnapshotChanged:
                raise HTTPException(409, "directory changed")
        notes = await NoteRepository(session).list(user.id, include_deleted=includeDeleted, include_content=includeContent)
        return {"notes": [_note_out(note, include_content=includeContent) for note in notes]}


@router.post("/notes/search")
async def search_notes(
    payload: NoteSearchPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        if payload.noteId:
            await _get_note(session, user.id, payload.noteId)
        limit = max(1, min(payload.limit, 20))
        if payload.mode == "literal":
            results = await literal_search_notes(
                session,
                user.id,
                payload.query,
                note_id=payload.noteId,
                scope=payload.scope,
                limit=limit,
            )
            query_plan = understand_literal_search_query(payload.query)
        else:
            results = await hybrid_search_notes(
                session,
                user.id,
                payload.query,
                note_id=payload.noteId,
                limit=limit,
            )
            query_plan = understand_note_query(payload.query, note_id=payload.noteId)
        return {
            "query": {
                "originalQuery": query_plan.original_query,
                "searchQuery": query_plan.search_query,
                "intent": query_plan.intent,
                "scopeHint": query_plan.scope_hint,
                "terms": query_plan.terms,
                "rewrittenQueries": query_plan.rewritten_queries,
            },
            "results": [source_to_dict(item) for item in results],
        }


def _rag_eval_case_from_payload(payload: RagEvalCasePayload, index: int) -> RagEvalCase:
    return RagEvalCase(
        id=(payload.id or f"case-{index + 1}")[:120],
        query=payload.query.strip(),
        note_id=payload.noteId,
        expected_note_ids=payload.expectedNoteIds,
        expected_section_ids=payload.expectedSectionIds,
        expected_chunk_ids=payload.expectedChunkIds,
        expected_keywords=payload.expectedKeywords,
    )


@router.post("/notes/rag-eval")
async def evaluate_rag(
    payload: RagEvalPayload,
    user: CurrentUser = Depends(redis_rate_limit("ai-index", cfg.INDEX_RATE_LIMIT)),
):
    cases = [
        _rag_eval_case_from_payload(item, index)
        for index, item in enumerate(payload.cases[:100])
        if item.query.strip()
    ]
    if not cases:
        raise HTTPException(status_code=400, detail="at least one eval case is required")

    async with AsyncSessionLocal() as session:
        for case in cases:
            if case.note_id:
                await _get_note(session, user.id, case.note_id)
        return await run_rag_eval(
            session,
            user.id,
            cases,
            limit=max(1, min(payload.limit, 20)),
            success_at=max(1, min(payload.successAt, 20)),
            keyword_threshold=max(0.0, min(payload.keywordThreshold, 1.0)),
        )


@router.post("/notes/rag-eval/auto")
async def evaluate_rag_auto(
    payload: RagEvalAutoPayload,
    user: CurrentUser = Depends(redis_rate_limit("ai-index", cfg.INDEX_RATE_LIMIT)),
):
    async with AsyncSessionLocal() as session:
        cases = await build_auto_rag_eval_cases(
            session,
            user.id,
            case_limit=max(1, min(payload.caseLimit, 100)),
        )
        return await run_rag_eval(
            session,
            user.id,
            cases,
            limit=max(1, min(payload.resultLimit, 20)),
            success_at=max(1, min(payload.successAt, 20)),
            keyword_threshold=max(0.0, min(payload.keywordThreshold, 1.0)),
        )


@router.post("/notes/context")
async def build_global_note_context(
    payload: NoteContextPayload,
    user: CurrentUser = Depends(get_current_user),
):
    if not payload.currentNoteId:
        raise HTTPException(status_code=400, detail="currentNoteId is required")
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, payload.currentNoteId)
        context = await build_note_context(
            session,
            user.id,
            note,
            question=payload.question,
            selected_text=payload.selectedText,
            unsaved_content=payload.unsavedContent,
            current_section_id=payload.currentSectionId,
        )
        return {
            "contextMode": context.context_mode,
            "contextText": context.context_text,
            "sources": [source_to_dict(source) for source in context.sources],
        }


def _creation_digest(payload: NotePayload) -> str:
    # Hash normalized creation fields only. A later PUT cannot change this receipt.
    fields = payload.model_dump(exclude={"idempotencyKey"})
    fields["title"] = _clean_title(payload.title)
    return _content_hash(json.dumps(fields, sort_keys=True, ensure_ascii=False, separators=(",", ":")))


def _creation_result(note: Note, payload: NotePayload, digest: str) -> dict:
    if note.deleted_at:
        raise HTTPException(410, "这篇笔记已移入回收站，请从回收站恢复。")
    if note.creation_digest is None:
        # Old rows may predate current limits. Hash the stored values as-is
        # for comparison only, never treat them as a new write.
        current = NotePayload.model_construct(id=note.id if payload.id else None, title=note.title, content=note.content,
                              tags=note.tags, summary=note.summary, categoryId=note.category_id,
                              isPinned=note.is_pinned, isFavorite=note.is_favorite)
        actual = _creation_digest(current)
    else:
        actual = note.creation_digest
    if actual != digest:
        raise HTTPException(409, "创建请求与先前内容不一致，请核对已有笔记。")
    return {"note": {**_note_out(note), "creationContentHash": _content_hash(payload.content)}}


@router.post("/notes")
async def create_note(
    payload: NotePayload,
    user: CurrentUser = Depends(get_current_user),
):
    key = (payload.idempotencyKey or "").strip() or None
    if (key and len(key) > 160) or (payload.id and len(payload.id) > 64):
        raise HTTPException(422, "笔记或请求标识过长。")
    digest = _creation_digest(payload) if key else None
    async with AsyncSessionLocal() as session:
        if payload.categoryId:
            await lock_directory(session, user.id)
        repository = NoteRepository(session)
        if key:
            existing = await repository.get_by_creation_key(user.id, key)
            if existing:
                return _creation_result(existing, payload, digest)
        await _ensure_category(session, user.id, payload.categoryId)
        note = Note(
            id=payload.id or random_id(), user_id=user.id, title=_clean_title(payload.title),
            category_id=payload.categoryId, summary=payload.summary, tags=payload.tags,
            content=payload.content, is_pinned=payload.isPinned, is_favorite=payload.isFavorite,
            index_status="pending", idempotency_key=key, creation_digest=digest,
        )
        winner = await repository.insert_or_replay(user.id, note, explicit_id=bool(payload.id))
        if winner is None:
            raise HTTPException(409, "笔记标识冲突，请核对已有笔记。")
        if winner is not note:
            return _creation_result(winner, payload, digest)
        await index_note_now(session, note)
        await session.flush()
        await session.refresh(note)
        result = _creation_result(note, payload, digest) if key else {"note": _note_out(note)}
        await session.commit()
        return result


@router.get("/notes/{note_id}")
async def get_note(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id)
        return {"note": _note_out(note)}


@router.post("/notes/{note_id}/context")
async def build_current_note_context(
    note_id: str,
    payload: NoteContextPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id)
        context = await build_note_context(
            session,
            user.id,
            note,
            question=payload.question,
            selected_text=payload.selectedText,
            unsaved_content=payload.unsavedContent,
            current_section_id=payload.currentSectionId,
        )
        return {
            "contextMode": context.context_mode,
            "contextText": context.context_text,
            "sources": [source_to_dict(source) for source in context.sources],
        }


@router.post("/notes/{note_id}/sections/read")
async def read_current_note_sections(
    note_id: str,
    payload: ReadSectionsPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        await _get_note(session, user.id, note_id)
        sections = await read_note_sections(session, user.id, note_id, payload.sectionIds)
        return {"sections": [_section_out(section) for section in sections]}


@router.put("/notes/{note_id}")
async def update_note(
    note_id: str,
    payload: NoteUpdatePayload,
    user: CurrentUser = Depends(get_current_user),
):
    changes = NoteChanges(
        title=payload.title, category_id=payload.categoryId,
        category_provided="categoryId" in payload.model_fields_set, summary=payload.summary,
        tags=payload.tags, content=payload.content, pinned=payload.isPinned, favorite=payload.isFavorite,
        index_status=payload.indexStatus, source=payload.source, change_summary=payload.changeSummary,
        expected_updated_at=payload.expectedUpdatedAt, expected_content_hash=payload.expectedContentHash,
    )
    async with AsyncSessionLocal() as session:
        try:
            note = await apply_note_changes(session, user.id, note_id, changes)
        except NoteWriteError as error:
            status = 404 if error.code in {"note_missing", "category_missing"} else 409
            raise HTTPException(status_code=status, detail=error.detail) from error
        return {"note": _note_out(note)}


@router.delete("/notes/{note_id}")
async def delete_note(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id, for_update=True)
        note.deleted_at = _now()
        await index_note_now(session, note)
        await session.commit()
        return {"ok": True}


@router.post("/notes/{note_id}/restore")
async def restore_note(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        await lock_directory(session, user.id)
        note = await _get_note(session, user.id, note_id, include_deleted=True, for_update=True)
        if note.deleted_at is not None:
            if note.category_id and not await NoteRepository(session).get_category(user.id, note.category_id):
                note.category_id = None
            note.deleted_at = None
            await index_note_now(session, note)
        return {"note": await _commit_note(session, note)}


@router.get("/notes/{note_id}/versions")
async def list_note_versions(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
    limit: int = 50,
    cursor: str | None = None,
):
    if not 1 <= limit <= 100:
        raise HTTPException(400, "invalid version page size")
    async with AsyncSessionLocal() as session:
        await _get_note(session, user.id, note_id, include_deleted=True)
        try:
            rows = await NoteRepository(session).list_versions(user.id, note_id, limit, cursor)
        except ValueError:
            raise HTTPException(400, "invalid version cursor") from None
        return {"versions": [_version_out(row) for row in rows[:limit]],
                "nextCursor": rows[limit-1].id if len(rows) > limit else None}


@router.get("/notes/{note_id}/versions/{version_id}")
async def get_note_version(note_id: str, version_id: str, user: CurrentUser = Depends(get_current_user)):
    async with AsyncSessionLocal() as session:
        await _get_note(session, user.id, note_id, include_deleted=True)
        version = await NoteRepository(session).get_version(user.id, note_id, version_id)
        if not version:
            raise HTTPException(404, "version not found")
        return {"version": _version_out(version, detail=True)}


@router.post("/notes/{note_id}/versions/{version_id}/restore")
async def restore_note_version(
    note_id: str,
    version_id: str,
    payload: RestoreVersionPayload,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        try:
            note = await lock_writable_note(session, user.id, note_id)
            check_note_version(note, payload.expectedContentHash)
        except NoteWriteError as error:
            if error.code in {"note_missing", "note_deleted"}:
                raise HTTPException(404, "note not found") from error
            raise HTTPException(status_code=409, detail=error.detail) from error
        version = await NoteRepository(session).get_version(user.id, note_id, version_id)
        if version is None:
            raise HTTPException(status_code=404, detail="version not found")

        replace_note_content(session, note, version.content, source="restore", summary=f"restore version {version.id}")
        note.title = version.title
        await index_note_now(session, note)
        return {"note": await _commit_note(session, note)}


@router.post("/notes/{note_id}/reindex")
async def reindex_note(
    note_id: str,
    payload: Optional[ReindexPayload] = None,
    user: CurrentUser = Depends(redis_rate_limit("ai-index", cfg.INDEX_RATE_LIMIT)),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id, for_update=True)
        job = await index_note_now(session, note)
        note_result = await _commit_note(session, note)
        await session.refresh(job)
        return {"note": note_result, "job": _index_job_out(job)}


@router.get("/notes/{note_id}/outline")
async def get_note_outline(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id)
        sections = await NoteRepository(session).list_sections(user.id, note.id)
        return {
            "noteId": note.id,
            "indexStatus": note.index_status,
            "sections": [_section_out(section) for section in sections],
        }


@router.get("/notes/{note_id}/embedding-status")
async def get_note_embedding_status(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id)
        counts, latest = await NoteRepository(session).embedding_status(user.id, note.id)
        return {
            "noteId": note.id,
            "indexStatus": note.index_status,
            "embeddingCounts": counts,
            "provider": latest.provider if latest else None,
            "model": latest.embedding_model if latest else None,
            "dimensions": latest.embedding_dim if latest else None,
            "latestStatus": latest.status if latest else None,
            "latestError": latest.error_message if latest else None,
            "latestIndexedAt": _dt(latest.indexed_at) if latest else None,
        }


@router.get("/notes/{note_id}/related")
async def get_related_notes(
    note_id: str,
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        note = await _get_note(session, user.id, note_id)
        related = await list_related_notes(session, user.id, note)
        return {"related": [source_to_dict(source) for source in related]}


@router.get("/index-jobs")
async def list_index_jobs(
    noteId: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    async with AsyncSessionLocal() as session:
        jobs = await IndexJobRepository(session).list(user.id, note_id=noteId, limit=50)
        return {"jobs": [_index_job_out(job) for job in jobs]}


@router.post("/rag-v2/reindex")
async def reindex_rag_v2(
    payload: RagV2ReindexPayload,
    user: CurrentUser = Depends(redis_rate_limit("ai-index", cfg.INDEX_RATE_LIMIT)),
):
    from app.rag.pipeline.indexer import enqueue_rag_rebuild
    from app.services.index_worker import notify_index_worker

    async with AsyncSessionLocal() as session:
        jobs = await enqueue_rag_rebuild(
            session,
            user.id,
            note_id=payload.noteId,
            force=payload.force,
            limit=payload.limit,
        )
        if payload.noteId and not jobs:
            raise HTTPException(status_code=404, detail="note not found")
        await session.commit()
        notify_index_worker()
        return {"queued": len(jobs), "jobs": [_index_job_out(job) for job in jobs]}


@router.get("/rag-v2/index-status")
async def rag_v2_index_status(
    noteId: Optional[str] = Query(None),
    user: CurrentUser = Depends(get_current_user),
):
    from app.rag.pipeline.indexer import rag_index_diagnostics

    async with AsyncSessionLocal() as session:
        if noteId:
            await _get_note(session, user.id, noteId)
        return await rag_index_diagnostics(session, user.id, note_id=noteId)
