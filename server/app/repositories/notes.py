from __future__ import annotations

from datetime import datetime

from sqlalchemy import and_, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import load_only

from app.services.note_indexing import profile
from app.models.db import Note, NoteCategory, NoteEmbedding, NoteSection, NoteVersion
from app.repositories.base import Repository, require_user_id


class NoteRepository(Repository):
    async def catalog_version(self, user_id: str) -> str | None:
        from sqlalchemy import text
        owner = require_user_id(user_id)
        if self.session.bind.dialect.name != "postgresql":
            return None
        version = await self.session.scalar(text(
            "SELECT revision FROM note_catalog_versions WHERE user_id = :owner"
        ), {"owner": owner})
        return f"v2-{version or 0}"

    async def get_by_creation_key(self, user_id: str, idempotency_key: str) -> Note | None:
        user_id = require_user_id(user_id)
        return await self.session.scalar(
            select(Note)
            .where(
                Note.user_id == user_id,
                Note.idempotency_key == idempotency_key,
            )
            .limit(1)
        )

    async def insert_or_replay(self, user_id: str, note: Note, *, explicit_id: bool) -> Note | None:
        """Return the new object, an owned winner, or None for a conflicting ID."""
        owner = require_user_id(user_id)
        if note.user_id != owner:
            raise ValueError("note owner mismatch")
        key = note.idempotency_key
        try:
            async with self.session.begin_nested():
                self.session.add(note)
                await self.session.flush()
            return note
        except IntegrityError as error:
            # A caller-supplied ID can hit the primary key before the creation
            # key. A generated ID collision or unrelated constraint must escape.
            name = getattr(error.orig.__cause__, "constraint_name", None)
            if not ((key and name == "uq_notes_user_idempotency") or (explicit_id and name == "notes_pkey")):
                raise
            return await self.get_by_creation_key(owner, key) if key else None

    async def get_active(self, user_id: str, note_id: str) -> Note | None:
        user_id = require_user_id(user_id)
        return await self.session.scalar(
            select(Note).where(Note.id == note_id, Note.user_id == user_id, Note.deleted_at.is_(None))
        )

    async def match_active_titles(self, user_id: str, title: str) -> list[tuple[str, str]]:
        user_id = require_user_id(user_id)
        exact_match = func.lower(Note.title) == title.lower()
        result = await self.session.execute(
            select(Note.id, Note.title)
            .where(Note.user_id == user_id, Note.deleted_at.is_(None), Note.title.icontains(title, autoescape=True))
            .order_by(exact_match.desc(), Note.id)
            .limit(2)
        )
        return [(note_id, name) for note_id, name in result]

    async def get(
        self,
        user_id: str,
        note_id: str,
        *,
        include_deleted: bool = False,
        for_update: bool = False,
    ) -> Note | None:
        user_id = require_user_id(user_id)
        conditions = [Note.id == note_id, Note.user_id == user_id]
        if not include_deleted:
            conditions.append(Note.deleted_at.is_(None))
        statement = select(Note).where(and_(*conditions))
        if for_update:
            # Serialize note mutations without blocking foreign-key references.
            statement = statement.with_for_update(key_share=True).execution_options(populate_existing=True)
        return await self.session.scalar(statement)

    async def list(self, user_id: str, *, include_deleted: bool = False, include_content: bool = True,
                   scope=None, after=None, limit=None) -> list[Note]:
        user_id = require_user_id(user_id)
        stmt = select(Note).where(Note.user_id == user_id)
        if not include_content:
            stmt = stmt.options(load_only(
                Note.id, Note.title, Note.category_id, Note.summary, Note.tags, Note.is_pinned, Note.is_favorite,
                Note.index_status, Note.created_at, Note.updated_at, Note.deleted_at,
                raiseload=True,
            ))
        from sqlalchemy import tuple_
        if scope == "trash":
            stmt = stmt.where(Note.deleted_at.is_not(None))
            keys = (Note.deleted_at, Note.id)
        else:
            if scope == "active" or not include_deleted:
                stmt = stmt.where(Note.deleted_at.is_(None))
            keys = (Note.is_pinned, Note.updated_at, Note.id)
        if after:
            stmt = stmt.where(tuple_(*keys) < tuple(after))
        result = await self.session.execute(stmt.order_by(*(key.desc() for key in keys)).limit(limit))
        return list(result.scalars().all())

    async def get_category(
        self,
        user_id: str,
        category_id: str,
        *,
        include_deleted: bool = False,
    ) -> NoteCategory | None:
        user_id = require_user_id(user_id)
        stmt = select(NoteCategory).where(NoteCategory.id == category_id, NoteCategory.user_id == user_id)
        if not include_deleted:
            stmt = stmt.where(NoteCategory.deleted_at.is_(None))
        return await self.session.scalar(stmt)

    async def list_categories(self, user_id: str, *, include_deleted: bool = False) -> list[NoteCategory]:
        user_id = require_user_id(user_id)
        stmt = select(NoteCategory).where(NoteCategory.user_id == user_id)
        if not include_deleted:
            stmt = stmt.where(NoteCategory.deleted_at.is_(None))
        result = await self.session.execute(stmt.order_by(NoteCategory.sort_order, NoteCategory.created_at, NoteCategory.id))
        return list(result.scalars().all())

    async def descendant_category_ids(self, user_id: str, category_id: str) -> set[str]:
        user_id = require_user_id(user_id)
        result = await self.session.execute(
            select(NoteCategory.id, NoteCategory.parent_id).where(
                NoteCategory.user_id == user_id,
                NoteCategory.deleted_at.is_(None),
            )
        )
        children: dict[str | None, list[str]] = {}
        for item_id, parent_id in result.all():
            children.setdefault(parent_id, []).append(item_id)
        collected: set[str] = set()
        stack = [category_id]
        while stack:
            current = stack.pop()
            if current in collected:
                continue
            collected.add(current)
            stack.extend(children.get(current, []))
        return collected

    async def soft_delete_categories_and_notes(
        self,
        user_id: str,
        category_ids: set[str],
        deleted_at: datetime,
    ) -> None:
        user_id = require_user_id(user_id)
        await self.session.execute(
            update(NoteCategory)
            .where(NoteCategory.user_id == user_id, NoteCategory.id.in_(category_ids))
            .values(deleted_at=deleted_at)
        )
        await self.session.execute(
            update(Note)
            .where(Note.user_id == user_id, Note.category_id.in_(category_ids), Note.deleted_at.is_(None))
            .values(deleted_at=deleted_at, search_revision=Note.search_revision + 1)
        )

    async def list_sections(self, user_id: str, note_id: str) -> list[NoteSection]:
        user_id = require_user_id(user_id)
        result = await self.session.execute(
            select(NoteSection).join(Note, Note.id == NoteSection.note_id).where(
                Note.user_id == user_id, Note.deleted_at.is_(None),
                Note.section_revision == Note.search_revision, Note.section_profile == profile(False))
            .where(NoteSection.user_id == user_id, NoteSection.note_id == note_id)
            .order_by(NoteSection.sort_order)
        )
        return list(result.scalars().all())

    async def get_section(self, user_id: str, note_id: str, section_id: str) -> NoteSection | None:
        user_id = require_user_id(user_id)
        return await self.session.scalar(
            select(NoteSection).join(Note, Note.id == NoteSection.note_id).where(
                Note.user_id == user_id, Note.deleted_at.is_(None),
                Note.section_revision == Note.search_revision, Note.section_profile == profile(False)).where(
                NoteSection.id == section_id,
                NoteSection.note_id == note_id,
                NoteSection.user_id == user_id,
            )
        )

    async def list_versions(self, user_id: str, note_id: str, limit: int, cursor: str | None):
        from sqlalchemy import tuple_
        v = NoteVersion
        scope = (v.note_id == note_id, v.user_id == require_user_id(user_id))
        query = select(v).where(*scope).options(load_only(
            v.id, v.note_id, v.title, v.change_summary, v.source, v.created_at, raiseload=True))
        if cursor:
            stamp = await self.session.scalar(select(v.created_at).where(*scope, v.id == cursor))
            if stamp is None:
                raise ValueError("invalid version cursor")
            query = query.where(tuple_(v.created_at, v.id) < tuple_(stamp, cursor))
        rows = await self.session.scalars(query.order_by(v.created_at.desc(), v.id.desc()).limit(limit+1))
        return list(rows)

    async def get_version(self, user_id: str, note_id: str, version_id: str) -> NoteVersion | None:
        user_id = require_user_id(user_id)
        return await self.session.scalar(
            select(NoteVersion).where(
                NoteVersion.id == version_id,
                NoteVersion.note_id == note_id,
                NoteVersion.user_id == user_id,
            )
        )

    async def embedding_status(self, user_id: str, note_id: str) -> tuple[dict[str, int], NoteEmbedding | None]:
        user_id = require_user_id(user_id)
        counts_result = await self.session.execute(
            select(NoteEmbedding.status, func.count(NoteEmbedding.id))
            .where(NoteEmbedding.note_id == note_id, NoteEmbedding.user_id == user_id)
            .group_by(NoteEmbedding.status)
        )
        latest = await self.session.scalar(
            select(NoteEmbedding)
            .where(NoteEmbedding.note_id == note_id, NoteEmbedding.user_id == user_id)
            .order_by(NoteEmbedding.created_at.desc())
            .limit(1)
        )
        return {status: count for status, count in counts_result.all()}, latest
