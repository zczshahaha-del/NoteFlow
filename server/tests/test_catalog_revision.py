"""PostgreSQL keyset paging under simultaneous catalog mutations."""
import json
import os
import time
import unittest
from uuid import uuid4
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import delete, text, update

from app.database import AsyncSessionLocal as S, engine
from app.deps import CurrentUser
from app.models.db import Note, NoteCategory, User
from app.repositories.notes import NoteRepository
from app.routers import notes


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "requires migrated isolated PostgreSQL")
class CatalogRevisionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        uid = uuid4().hex
        self.user = CurrentUser(id=uid, email=uid+"@local.test", display_name="test")
        async with S.begin() as db:
            db.add(User(id=uid, email=self.user.email, display_name="test"))

    async def asyncTearDown(self):
        async with S.begin() as db:
            await db.execute(delete(User).filter_by(id=self.user.id))

    async def seed(self, count):
        async with S.begin() as db:
            await db.execute(text("""
                INSERT INTO notes (id,user_id,title,tags,content,is_pinned,is_favorite,
                  index_status,created_at,updated_at)
                SELECT :uid || '-' || n, :uid, 'sample', '[]', 'body', n % 7 = 0, false,
                       'pending', now(), now() FROM generate_series(1,:n) AS n
            """), dict(uid=self.user.id, n=count))

    async def version(self):
        return (await notes.list_categories(False, self.user)).get("catalogVersion")

    async def page(self, version, cursor=None):
        options = dict(catalogVersion=version) if version else {}
        return await notes.list_notes(False, self.user, False, "active", 200, cursor, **options)

    async def test_large_catalog_reads_one_extra_row_per_page(self):
        await self.seed(10000)
        uid = self.user.id
        async with S.begin() as db:
            await db.execute(text("""
                INSERT INTO note_versions (id,note_id,user_id,title,content,source,created_at)
                SELECT :uid || '-' || n, :uid || '-1', :uid, 'sample', 'body', 'manual_edit', now()
                FROM generate_series(1,10000) AS n
            """), dict(uid=uid))
            for table, query in (
                ("notes", """SELECT id,title,category_id,summary,tags,is_pinned,is_favorite,index_status,
                  created_at,updated_at,deleted_at FROM notes WHERE user_id=:uid AND deleted_at IS NULL
                  ORDER BY is_pinned DESC,updated_at DESC,id DESC LIMIT 201"""),
                ("note_versions", """SELECT id,note_id,title,source,change_summary,created_at
                  FROM note_versions WHERE user_id=:uid AND note_id=:key ORDER BY created_at DESC,id DESC LIMIT 51"""),
            ):
                await db.execute(text("ANALYZE " + table))
                result = await db.scalar(text("EXPLAIN (ANALYZE, FORMAT JSON) " + query), dict(uid=uid, key=uid+"-1"))
                info = (json.loads(result) if isinstance(result, str) else result)[0]
                node = info["Plan"]["Plans"][0]
                print("PLAN", table, node["Node Type"], node.get("Index Name"), info["Execution Time"], "ms")
        reads = []
        original = NoteRepository.list
        async def observe(repo, owner, **kw):
            result = await original(repo, owner, **kw)
            reads.append(len(result))
            return result
        version = await self.version()
        with patch.object(NoteRepository, "list", observe):
            start = time.perf_counter()
            first = page = await self.page(version)
            first_ms = round((time.perf_counter() - start) * 1000, 2)
            ids = []
            while True:
                ids.extend(n["id"] for n in page["notes"])
                if not page["nextCursor"]:
                    break
                page = await self.page(version, page["nextCursor"])
        print("notes read", sum(reads), "max", max(reads), "first page", first_ms, "ms")
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(len(ids), 10000)
        self.assertEqual(max(reads), 201)
        self.assertEqual(len(reads), 50)
        self.assertTrue(version)
        self.assertEqual(first["snapshotVersion"], version)
        self.assertNotIn("content", first["notes"][0])

    async def test_commits_invalidate_pages_but_rolled_back_changes_do_not(self):
        await self.seed(500)
        version = await self.version()
        self.assertIsNotNone(version)
        key = self.user.id+"-1"
        async with S() as db:
            await db.execute(update(Note).where(Note.id == key).values(title="rollback"))
            self.assertEqual(await self.version(), version)
            await db.rollback()
        self.assertEqual(await self.version(), version)
        category = NoteCategory(id=uuid4().hex, user_id=self.user.id, name="文件夹")
        async with S.begin() as db:
            db.add(category)
        with self.assertRaises(HTTPException) as between_categories_and_notes:
            await self.page(version)
        self.assertEqual(between_categories_and_notes.exception.status_code, 409)
        for mutation in [
            update(Note).where(Note.id == key).values(title="new"),
            update(Note).where(Note.id == key).values(is_pinned=True, category_id=category.id),
            update(NoteCategory).where(NoteCategory.id == category.id).values(name="renamed"),
            update(Note).where(Note.id == key).values(deleted_at=text("now()")),
            update(Note).where(Note.id == key).values(deleted_at=None),
            delete(Note).where(Note.id == key),
            delete(NoteCategory).where(NoteCategory.id == category.id),
        ]:
            version = await self.version()
            first = await self.page(version)
            async with S.begin() as db:
                await db.execute(mutation)
            with self.assertRaises(HTTPException) as conflict:
                await self.page(version, first["nextCursor"])
            self.assertEqual(conflict.exception.status_code, 409)

    async def test_owner_isolation_simultaneous_commits_and_protocol_binding(self):
        import asyncio
        await self.seed(501)
        uid = self.user.id
        version = await self.version()
        cursor = (await self.page(version))["nextCursor"]
        with self.assertRaises(HTTPException) as mixed:
            await self.page(None, cursor)
        self.assertEqual(mixed.exception.status_code, 400)
        other = uuid4().hex
        async with S.begin() as db:
            db.add(User(id=other, email=other+"@local.test", display_name="peer"))
            await db.flush()
            db.add(Note(id=other, user_id=other, title="peer", content="peer"))
        try:
            self.assertEqual(len((await self.page(version, cursor))["notes"]), 200)
            peer = CurrentUser(id=other, email=other+"@local.test", display_name="peer")
            with self.assertRaises(HTTPException) as foreign:
                await notes.list_notes(False, peer, False, "active", 200, cursor, version)
            self.assertEqual(foreign.exception.status_code, 400)
        finally:
            async with S.begin() as db:
                await db.execute(delete(User).filter_by(id=other))

        async def change(n):
            async with S.begin() as db:
                await db.execute(update(Note).where(Note.id == uid+"-"+str(n)).values(deleted_at=text("now()")))
        await asyncio.gather(change(1), change(2))
        self.assertEqual(int((await self.version()).split("-")[1]), int(version.split("-")[1]) + 2)
        trash = await notes.list_notes(False, self.user, False, "trash", 1, None, "current")
        self.assertTrue(trash["nextCursor"])
        await change(3)
        with self.assertRaises(HTTPException) as changed:
            await notes.list_notes(False, self.user, False, "trash", 1, trash["nextCursor"], "current")
        self.assertEqual(changed.exception.status_code, 409)
