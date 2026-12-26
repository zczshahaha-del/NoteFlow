from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime
from typing import Optional

from sqlalchemy.ext.asyncio import AsyncSession

from app.services.directory import lock_directory
from app.models.db import Note, NoteVersion
from app.repositories.notes import NoteRepository
from app.services.markdown_index import index_note_now
from app.utils import random_id


@dataclass(frozen=True)
class NoteChanges:
    title: str | None = None
    category_id: str | None = None
    category_provided: bool = False
    summary: str | None = None
    tags: list[str] | None = None
    content: str | None = None
    pinned: bool | None = None
    favorite: bool | None = None
    index_status: str | None = None
    source: str = "manual_edit"
    change_summary: str | None = None
    expected_updated_at: str | None = None
    expected_content_hash: str | None = None


class NoteWriteError(Exception):
    def __init__(self, code: str, detail: str | dict[str, str]):
        super().__init__(code)
        self.code = code
        self.detail = detail


def has_note_version_conflict(expected_updated_at: Optional[str], current_updated_at: Optional[datetime]) -> bool:
    return bool(
        expected_updated_at
        and current_updated_at
        and expected_updated_at != current_updated_at.isoformat()
    )


def content_hash(content: str) -> str:
    return hashlib.sha256((content or "").encode("utf-8")).hexdigest()


def has_note_content_conflict(expected_content_hash: Optional[str], current_content: str) -> bool:
    return bool(expected_content_hash and expected_content_hash != content_hash(current_content))


def clean_note_title(value: str) -> str:
    title = value.strip().removesuffix(".md").strip()
    return title[:255] or "未命名笔记"


def make_note_version(note: Note, source: str, change_summary: Optional[str]) -> NoteVersion:
    return NoteVersion(
        id=random_id(),
        note_id=note.id,
        user_id=note.user_id,
        title=note.title,
        content=note.content or "",
        change_summary=change_summary,
        source=source or "manual_edit",
    )


def check_note_version(note: Note, expected_hash: str | None, expected_time: str | None = None) -> None:
    content_conflict = (
        has_note_content_conflict(expected_hash, note.content or "")
        if expected_hash
        else has_note_version_conflict(expected_time, note.updated_at)
    )
    if content_conflict:
        raise NoteWriteError("version_conflict", {
            "code": "NOTE_VERSION_CONFLICT",
            "message": "笔记已在其他设备更新，请先处理同步冲突。",
            "currentUpdatedAt": note.updated_at.isoformat(),
            "currentContentHash": content_hash(note.content or ""),
        })


async def lock_writable_note(session: AsyncSession, user_id: str, note_id: str) -> Note:
    note = await NoteRepository(session).get(user_id, note_id, include_deleted=True, for_update=True)
    if note is None:
        raise NoteWriteError("note_missing", "note not found")
    if note.deleted_at is not None:
        raise NoteWriteError("note_deleted", "note is deleted")
    return note


def replace_note_content(session: AsyncSession, note: Note, content: str, *, source: str,
                         summary: str | None, index_status: str = "pending") -> NoteVersion:
    """Snapshot the locked predecessor. The caller owns indexing, receipts and commit."""
    version = make_note_version(note, source, summary)
    session.add(version)
    note.content = content
    note.index_status = index_status
    return version


async def apply_note_changes(session: AsyncSession, user_id: str, note_id: str, changes: NoteChanges) -> Note:
    if changes.category_provided:
        await lock_directory(session, user_id)
    note = await lock_writable_note(session, user_id, note_id)
    if changes.category_provided and changes.category_id and await NoteRepository(session).get_category(user_id, changes.category_id) is None:
        raise NoteWriteError("category_missing", "category not found")

    if changes.content is not None and not (changes.expected_content_hash or changes.expected_updated_at):
        raise NoteWriteError("version_required", {
            "code": "NOTE_VERSION_REQUIRED",
            "message": "保存正文需要原版本，请先保留本地修改并重新读取笔记。",
        })
    check_note_version(note, changes.expected_content_hash, changes.expected_updated_at)
    content_changed = changes.content is not None and changes.content != (note.content or "")
    if content_changed:
        replace_note_content(session, note, changes.content or "", source=changes.source,
                             summary=changes.change_summary, index_status=changes.index_status or "pending")

    if changes.title is not None:
        note.title = clean_note_title(changes.title)
    if changes.category_provided:
        note.category_id = changes.category_id
    if changes.summary is not None:
        note.summary = changes.summary
    if changes.tags is not None:
        note.tags = changes.tags
    if changes.pinned is not None:
        note.is_pinned = changes.pinned
    if changes.favorite is not None:
        note.is_favorite = changes.favorite
    if changes.index_status is not None and not content_changed:
        note.index_status = changes.index_status
    if content_changed or changes.title is not None or changes.tags is not None:
        await index_note_now(session, note)

    await session.flush()
    await session.refresh(note)
    await session.commit()
    return note
