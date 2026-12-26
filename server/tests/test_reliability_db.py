"""Feature-level database regressions. Only run with an isolated PostgreSQL."""
import asyncio
from datetime import datetime
import os
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, select

from app.database import AsyncSessionLocal as S, engine
from app.deps import CurrentUser
from app.models.db import User, NoteCategory, Note, NoteVersion, IntegrationOutbox
from app.routers import notes
from app.services import knowledge_backup as backup


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "needs isolated PostgreSQL")
class LibraryTest(unittest.IsolatedAsyncioTestCase):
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
            await db.execute(delete(IntegrationOutbox).where(IntegrationOutbox.user_id == self.user.id))
            await db.execute(delete(User).where(User.id == self.user.id))

    async def folder(self, name, parent=None):
        row = await notes.create_category(notes.CategoryPayload(name=name, parentId=parent), self.user)
        return row["category"]["id"]

    async def interleave(self, owner, method, first, second):
        # Hold writer 1 immediately after the read. On the old path writer 2
        # commits against uncommitted state. After locking it must wait instead.
        entered, release = asyncio.Event(), asyncio.Event()
        original = getattr(owner, method)

        async def pause(*args, **kwargs):
            result = await original(*args, **kwargs)
            if not entered.is_set():
                entered.set()
                await asyncio.wait_for(release.wait(), 5)
            return result

        async def execute(fn):
            try:
                return await fn()
            except HTTPException as exc:
                return exc.status_code

        with patch.object(owner, method, pause):
            one = asyncio.create_task(execute(first))
            await asyncio.wait_for(entered.wait(), 3)
            two = asyncio.create_task(execute(second))
            await asyncio.wait([two], timeout=0.25)
            release.set()
            return await asyncio.wait_for(asyncio.gather(one, two), 6)

    async def test_portable_boundaries_and_legacy_markdown(self):
        import httpx
        from fastapi import FastAPI
        from app.routers import knowledge_backup as exports

        app = FastAPI()
        app.include_router(notes.router)
        app.include_router(exports.router)
        app.dependency_overrides[notes.get_current_user] = lambda: self.user
        tags = [str(n) for n in range(100)]
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def check_downloads(expected):
                for suffix in ("", "?volumes=true", "/markdown", "/markdown?noteId=portable"):
                    with self.subTest(expected=expected, suffix=suffix):
                        response = await client.get("/knowledge-backup" + suffix)
                        if suffix.startswith("/markdown"):
                            self.assertEqual(response.status_code, 200)
                            self.assertEqual([n["content"] for n in response.json()["notes"]], ["完整正文"])
                        else:
                            self.assertEqual(response.status_code, expected)
                            if expected == 409:
                                self.assertIn("Markdown", response.json()["detail"])

            parent = None
            for depth in range(65):
                if depth == 64:
                    level64 = parent
                parent = await self.folder(str(depth), parent)
            response = await client.post("/notes", json={"id": "portable", "title": "资料", "content": "完整正文",
                                                         "categoryId": parent, "tags": tags})
            self.assertEqual(response.status_code, 200)
            await check_downloads(200)
            package = backup.KnowledgeBackup.model_validate((await client.get("/knowledge-backup")).json())
            self.assertEqual((package.notes[0].tags, len(package.categories)), (tags, 65))
            for endpoint in ("/notes", "/categories"):
                self.assertEqual((await client.post(endpoint, json={"id": "invalid/id"})).status_code, 422)
            for method, url in (("PUT", "/notes/portable"), ("POST", "/notes")):
                with self.subTest(method=method):
                    invalid = await client.request(method, url, json={"tags": tags + ["101"]})
                    self.assertEqual(invalid.status_code, 422)
            async with S.begin() as db:
                (await db.get(Note, "portable")).tags = tags + ["101"]
            await check_downloads(409)
            await client.put("/notes/portable", json={"tags": tags})
            with self.subTest(case="66th folder"):
                self.assertEqual((await client.post("/categories", json={"parentId": parent})).status_code, 422)
            subtree = await self.folder("分支")
            await self.folder("叶子", subtree)
            with self.subTest(case="move subtree"):
                self.assertEqual((await client.put("/categories/"+subtree, json={"parentId": level64})).status_code, 422)
            async with S.begin() as db:
                db.add(NoteCategory(id=uuid4().hex, name="历史目录", parent_id=parent, user_id=self.user.id))
            await check_downloads(409)

    async def test_create_folder_overlapping_import_keeps_both_and_one_receipt(self):
        await notes.create_note(notes.NotePayload(title="导入样本", content="正文"), self.user)
        package = await backup.export_knowledge(self.user.id)
        request_id = uuid4().hex
        folder_locked, import_waiting = asyncio.Event(), asyncio.Event()
        lock = notes.lock_directory

        async def pause_folder(session, owner):
            await lock(session, owner)
            folder_locked.set()
            await asyncio.wait_for(import_waiting.wait(), 5)

        async def enter_import(session, owner):
            import_waiting.set()
            await lock(session, owner)

        async def restore():
            await asyncio.wait_for(folder_locked.wait(), 5)
            return await backup.import_knowledge(self.user.id, package, request_id)

        with patch.object(notes, "lock_directory", pause_folder), patch.object(backup, "lock_directory", enter_import):
            results = await asyncio.wait_for(asyncio.gather(
                self.folder("手工目录"), restore(), return_exceptions=True,
            ), 10)
        for value in results:
            if isinstance(value, Exception):
                raise value
        self.assertEqual(results[1], await restore())
        restored = await backup.export_knowledge(self.user.id)
        self.assertEqual(len(restored.notes), 2)
        self.assertEqual([r.id for r in restored.categories], [results[0]])

    async def test_opposing_moves_cannot_hide_both_directories(self):
        a, b = await self.folder("A"), await self.folder("B")
        def move(x, y):
            return notes.update_category(x, notes.CategoryPayload(parentId=y), self.user)
        pair = await self.interleave(notes, "_descendant_category_ids", lambda: move(a, b), lambda: move(b, a))
        self.assertEqual(sum(isinstance(item, dict) for item in pair), 1)
        self.assertIn(400, pair)
        self.assertEqual(len((await backup.export_knowledge(self.user.id)).categories), 2)

    async def test_delete_and_move_into_target_use_one_order(self):
        a, b = await self.folder("A"), await self.folder("B")
        _, moved = await self.interleave(notes, "_descendant_category_ids",
            lambda: notes.delete_category(a, self.user),
            lambda: notes.update_category(b, notes.CategoryPayload(parentId=a), self.user))
        self.assertEqual(moved, 404)
        self.assertEqual((await notes.list_categories(False, self.user))["categories"][0]["parentId"], None)

    async def test_legacy_cycles_are_visible_without_modifying_stored_edges(self):
        a, b = await self.folder("A"), await self.folder("B")
        async with S.begin() as db:
            (await db.get(NoteCategory, a)).parent_id = b
            (await db.get(NoteCategory, b)).parent_id = a
        listing = await notes.list_categories(False, self.user)
        self.assertEqual(sum(row["parentId"] is None for row in listing["categories"]), 1)
        self.assertEqual(len(listing["repairPreview"]), 1)
        with self.assertRaises(HTTPException) as err:
            await notes.delete_category(a, self.user)
        self.assertEqual(err.exception.status_code, 409)
        self.assertEqual(len((await backup.export_knowledge(self.user.id)).categories), 2)
        async with S() as db:
            self.assertEqual((await db.get(NoteCategory, a)).parent_id, b)
            self.assertEqual((await db.get(NoteCategory, b)).parent_id, a)

    async def test_deleted_folder_cannot_receive_note_during_delete(self):
        a = await self.folder("A")
        row = await notes.create_note(notes.NotePayload(content="text"), self.user)
        _, moved = await self.interleave(notes, "_descendant_category_ids",
            lambda: notes.delete_category(a, self.user),
            lambda: notes.update_note(row["note"]["id"], notes.NoteUpdatePayload(categoryId=a), self.user))
        self.assertEqual(moved, 404)
        self.assertIsNone((await notes.get_note(row["note"]["id"], self.user))["note"]["categoryId"])

    async def test_restore_note_from_deleted_folder_uses_root(self):
        a = await self.folder("A")
        row = await notes.create_note(notes.NotePayload(categoryId=a, content="text"), self.user)
        await notes.delete_category(a, self.user)
        restored = await notes.restore_note(row["note"]["id"], self.user)
        self.assertIsNone(restored["note"]["categoryId"])

    async def test_body_requires_a_version_but_metadata_does_not(self):
        original = (await notes.create_note(notes.NotePayload(title="示例", content="A"), self.user))["note"]
        async def save(**fields):
            return (await notes.update_note(original["id"], notes.NoteUpdatePayload(**fields), self.user))["note"]

        current = await save(content="B", expectedContentHash=original["contentHash"])
        for base in ({}, {"expectedContentHash": "", "expectedUpdatedAt": ""}, {"expectedContentHash": original["contentHash"]}):
            with self.subTest(base=base):
                with self.assertRaises(HTTPException) as error:
                    await save(content="C", title="不可写入", **base)
                self.assertEqual(error.exception.status_code, 409)
        self.assertEqual((await save(tags=["标签"]))["content"], "B")
        latest = await save(title="改名")
        self.assertEqual(latest["contentHash"], current["contentHash"])
        self.assertEqual((await save(content="", expectedUpdatedAt=latest["updatedAt"]))["content"], "")

    async def test_create_replay_lost_response_and_concurrency(self):
        from app.models.db import NoteIndexJob
        for explicit in (None, uuid4().hex):
            payload = notes.NotePayload(id=explicit, title="X", content="A", idempotencyKey=uuid4().hex)
            create = lambda: notes.create_note(payload, self.user)
            first, second = await self.interleave(notes, "index_note_now", create, create)
            self.assertEqual(first["note"]["id"], second["note"]["id"])
            note_id = first["note"]["id"]
            async with S() as db:
                jobs = list(await db.scalars(select(NoteIndexJob).filter_by(note_id=note_id)))
                self.assertEqual(len(jobs), 2)
            await notes.update_note(note_id, notes.NoteUpdatePayload(title="Y", content="B", expectedContentHash=first["note"]["contentHash"]), self.user)
            replay = (await create())["note"]
            self.assertEqual(replay["content"], "B")
            self.assertEqual(replay["creationContentHash"], first["note"]["contentHash"])

    async def test_changed_create_intent_conflicts_without_overwrite(self):
        payload = notes.NotePayload(title="A", content="text", idempotencyKey="create")
        await notes.create_note(payload, self.user)
        for change in (dict(title="B"), dict(content="edited"), dict(tags=["other"]), dict(id=uuid4().hex)):
            with self.assertRaises(HTTPException) as err:
                await notes.create_note(payload.model_copy(update=change), self.user)
            self.assertEqual(err.exception.status_code, 409)

    async def test_explicit_id_collision_cannot_replay_another_owners_note(self):
        peer_id = uuid4().hex
        other = CurrentUser(id=peer_id, email=peer_id+"@local.test", display_name="other")
        async with S.begin() as db:
            db.add(User(id=peer_id, email=other.email, display_name="other"))
        payload = notes.NotePayload(id=uuid4().hex, content="same", idempotencyKey="create")
        try:
            await notes.create_note(payload, self.user)
            with self.assertRaises(HTTPException) as err:
                await notes.create_note(payload, other)
            self.assertEqual(err.exception.status_code, 409)
            async with S() as db:
                self.assertIsNone(await db.scalar(select(Note).filter_by(user_id=peer_id)))
        finally:
            async with S.begin() as db:
                await db.execute(delete(User).where(User.id == peer_id))

    async def test_deleted_create_replay_is_explicit(self):
        payload = notes.NotePayload(content="text", idempotencyKey="create")
        row = await notes.create_note(payload, self.user)
        await notes.delete_note(row["note"]["id"], self.user)
        with self.assertRaises(HTTPException) as err:
            await notes.create_note(payload, self.user)
        self.assertEqual(err.exception.status_code, 410)

    async def test_legacy_cycle_catalog_and_snapshot_agree(self):
        from app.services.note_pages import digest
        a, b = await self.folder("A"), await self.folder("B")
        async with S.begin() as db:
            (await db.get(NoteCategory, a)).parent_id = b
            (await db.get(NoteCategory, b)).parent_id = a
        listing = await notes.list_categories(False, self.user)
        page = await notes.list_notes(False, self.user, False, "active", 20)
        self.assertEqual(page["snapshotVersion"], digest([listing["categories"], []]))

    async def test_history_summaries_are_bounded_with_equal_timestamps(self):
        row = (await notes.create_note(notes.NotePayload(content="now"), self.user))["note"]
        stamp = datetime.utcnow()
        async with S.begin() as db:
            db.add_all(NoteVersion(id=uuid4().hex, user_id=self.user.id, note_id=row["id"],
                                   content="historical"*600, title="v", created_at=stamp) for _ in range(101))
        first = await notes.list_note_versions(row["id"], self.user)
        self.assertLessEqual(len(first["versions"]), 50)
        self.assertTrue(all("content" not in v for v in first["versions"]))
        seen = set()
        while True:
            ids = {r["id"] for r in first["versions"]}
            self.assertFalse(ids & seen)
            seen.update(ids)
            if not first["nextCursor"]:
                break
            first = await notes.list_note_versions(row["id"], self.user, cursor=first["nextCursor"])
        self.assertEqual(len(seen), 101)
        detail = await notes.get_note_version(row["id"], seen.pop(), self.user)
        self.assertEqual(detail["version"]["content"], "historical"*600)
        other = (await notes.create_note(notes.NotePayload(), self.user))["note"]
        with self.assertRaises(HTTPException) as err:
            await notes.get_note_version(other["id"], seen.pop(), self.user)
        self.assertEqual(err.exception.status_code, 404)
