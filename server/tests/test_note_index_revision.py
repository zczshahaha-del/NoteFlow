import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, select

from app import database
from app.config import cfg
from app.models.db import KnowledgeBase, Note, NoteIndexJob, NoteVersion, RagIndexState, RagNode, User
from app.rag.service import RagRequest, configured_rag_service
from app.routers import knowledge, notes
from app.services import index_worker
from app.services.note_write import content_hash

S = database.AsyncSessionLocal
A, B = 'Project HAZEL code alpha', 'Project HAZEL code bravo'


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "requires disposable PostgreSQL")
class RevisionTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(database.engine.url.database.endswith("_test"))
        await database.engine.dispose()
        self.addAsyncCleanup(database.engine.dispose)
        self.enterContext(patch.multiple(cfg, EMBEDDING_PROVIDER="none", EMBEDDING_API_KEY="",
                                         RAG_RERANK_ENABLED=False, RAG_VECTOR_ENABLED=False))
        self.user = SimpleNamespace(id=uuid4().hex)
        self.key = uuid4().hex
        async with S.begin() as s:
            s.add(User(id=self.user.id, display_name='test', email=self.user.id + '@example.invalid'))

    async def asyncTearDown(self):
        async with S.begin() as s:
            await s.execute(delete(User).where(User.id == self.user.id))

    async def create(self):
        await notes.create_note(notes.NotePayload(id=self.key, title='示例', content=A), self.user)

    async def save(self, **kw):
        await notes.update_note(self.key, notes.NoteUpdatePayload(**kw), self.user)

    async def drain(self):
        for _ in range(30):
            if not await index_worker._claim_and_run_one():
                return
        self.fail("index queue did not drain")

    async def check_result(self):
        await self.drain()
        async with S() as s:
            self.assertEqual((await s.get(Note, self.key)).content, A)
            active = await s.scalars(select(RagNode.content).where(RagNode.note_id == self.key, RagNode.active))
            self.assertEqual(active.all(), [A])
            self.assertEqual((await s.get(RagIndexState, self.key)).published_revision, 3)
            self.assertEqual((await s.get(Note, self.key)).section_revision, 3)
        result = await configured_rag_service().retrieve(RagRequest(user_id=self.user.id, question='HAZEL alpha'))
        self.assertTrue(result.sources)
        self.assertIn('alpha', result.context_text)
        self.assertNotIn('bravo', result.context_text)

    async def test_restore_indexed_version(self):
        await self.create()
        await self.drain()
        await self.save(content=B, expectedContentHash=content_hash(A))
        await self.drain()
        async with S() as s:
            version = await s.scalar(select(NoteVersion.id).where(NoteVersion.note_id == self.key, NoteVersion.content == A))
        await notes.restore_note_version(self.key, version, notes.RestoreVersionPayload(expectedContentHash=notes._content_hash(B)), self.user)
        await self.check_result()

    async def test_return_to_cancelled_version(self):
        await self.create()
        await self.save(content=B, expectedContentHash=content_hash(A))
        await self.drain()
        with self.assertRaises(HTTPException) as error:
            await self.save(content=A, expectedContentHash=content_hash(A))
        self.assertEqual(error.exception.status_code, 409)
        await self.save(content=A, expectedContentHash=content_hash(B))
        await self.check_result()

    async def test_metadata(self):
        await self.create()
        await self.drain()
        await self.save(title='new')
        await self.save(tags=['new'])
        await self.save(isPinned=True, isFavorite=True)
        await self.check_result()

    async def test_snapshot(self):
        async with S.begin() as s:
            s.add(KnowledgeBase(user_id=self.user.id, tree_data=[dict(type='file', id=self.key, name='test')],
                                file_contents={self.key: A}))
        self.assertEqual((await knowledge.migrate_knowledge_base(self.user))['notesCreated'], 1)
        async with S() as s:
            jobs = await s.scalars(select(NoteIndexJob).filter_by(note_id=self.key))
            self.assertEqual(len(jobs.all()), 2)

    async def test_parallel_rebuild_and_soft_delete(self):
        from app.services.note_indexing import ensure_index_jobs
        await self.create()
        await self.drain()

        async def rebuild():
            async with S.begin() as s:
                note = await s.get(Note, self.key)
                jobs = await ensure_index_jobs(s, note, force=True)
                return tuple(j.id for j in jobs.values())

        self.assertEqual(len(set(await asyncio.gather(*(rebuild() for _ in range(12))))), 1)
        await notes.delete_note(self.key, self.user)
        await self.drain()
        result = await configured_rag_service().retrieve(RagRequest(user_id=self.user.id, question='HAZEL alpha'))
        self.assertFalse(result.sources)
        await notes.restore_note(self.key, self.user)
        await self.check_result()

    async def test_late_first_a(self):
        await self.create()
        await index_worker._claim_and_run_one()
        job_id = await index_worker._claim_one()
        claim, note = await index_worker._load_claim(job_id)
        prepared = await index_worker._prepare_index(note, rag=True)
        await self.save(content=B, expectedContentHash=content_hash(A))
        await self.drain()
        await self.save(content=A, expectedContentHash=content_hash(B))
        await self.check_result()
        await index_worker._publish_index(claim, note, prepared)
        async with S() as s:
            self.assertEqual((await s.get(NoteIndexJob, job_id)).status, 'cancelled')
        await self.check_result()

    async def test_return_after_failure(self):
        await self.create()
        async with S.begin() as s:
            for row in await s.scalars(select(NoteIndexJob).filter_by(note_id=self.key)):
                row.status = "failed"
        await self.save(content=B, expectedContentHash=content_hash(A))
        await self.drain()
        await self.save(content=A, expectedContentHash=content_hash(B))
        await self.check_result()

    async def test_embedding_inputs_and_rebuild_budget(self):
        import sys
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from app.models.db import RagEmbedding
        from app.services.embeddings import EmbeddingBatchResult
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[2] / "scripts"), *sys.path]):
            from reconcile_note_indexes import reconcile

        texts = []

        async def embed(values):
            texts.extend(values)
            dim = cfg.EMBEDDING_DIMENSIONS
            return EmbeddingBatchResult([[0.1] * dim for _ in values], "stub", cfg.EMBEDDING_MODEL, dim)

        def args(folder):
            return SimpleNamespace(user_id=self.user.id, batch_size=1, after_note_id="", max_notes=2,
                                   apply=True, cursor_file=Path(folder) / "cursor", max_embedding_tokens=0)

        with (patch.multiple(cfg, EMBEDDING_PROVIDER="stub", EMBEDDING_API_KEY="synthetic",
                             EMBEDDING_FAIL_INDEX_ON_ERROR=False),
              patch("app.services.embedding_index.embed_texts", side_effect=embed) as provider,
              TemporaryDirectory() as folder):
            await self.create()
            await self.drain()
            texts.clear()
            await self.save(title="ORCHID")
            await self.drain()
            self.assertTrue(any("ORCHID" in text for text in texts))
            texts.clear()
            await self.save(tags=["MINT"])
            await self.drain()
            self.assertTrue(any("MINT" in text for text in texts))
            provider.side_effect = TimeoutError()
            await self.save(content=B, expectedContentHash=content_hash(A))
            await self.drain()
            async with S() as s:
                self.assertTrue(await s.scalar(select(RagEmbedding.id).filter_by(note_id=self.key, status="failed")))
            config = args(folder)
            limited = await reconcile(config)
            self.assertEqual((limited["queued"], limited["paused"]), (0, 1))
            config.max_embedding_tokens = 10000
            provider.side_effect = embed
            self.assertEqual((await reconcile(config))["queued"], 2)
            await self.drain()
            self.assertEqual((await reconcile(config))["queued"], 0)
            with patch.object(cfg, "EMBEDDING_MODEL", "new-model"):
                self.assertEqual((await reconcile(config))["queued"], 2)
                await self.drain()
                self.assertEqual((await reconcile(config))["queued"], 0)

    async def test_cutover_requires_physical_index_rows_and_can_repair_them(self):
        import sys
        from pathlib import Path
        from app.models.db import NoteChunk
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[2] / "scripts"), *sys.path]):
            from reconcile_note_indexes import reconcile, ready_for_cutover

        await notes.create_note(notes.NotePayload(title="空白", content=""), self.user)
        await notes.create_note(notes.NotePayload(id=self.key, title="两节",
                                content="# 第一节\nHAZEL alpha\n# 第二节\nHAZEL bravo"), self.user)
        await self.drain()
        args = SimpleNamespace(user_id=self.user.id, batch_size=10, after_note_id="", max_notes=10,
                               apply=False, cursor_file=None, max_embedding_tokens=0)
        self.assertTrue(ready_for_cutover(await reconcile(args)))
        for model in (RagNode, NoteChunk):
            async with S.begin() as s:
                rows = (await s.scalars(select(model).filter_by(note_id=self.key))).all()
                self.assertGreaterEqual(len(rows), 2)
                await s.delete(rows[0])
        report = await reconcile(args)
        self.assertFalse(ready_for_cutover(report))
        self.assertEqual(report["missing"], 2)
        args.apply = True
        self.assertEqual((await reconcile(args))["queued"], 2)
        args.apply = False
        self.assertFalse(ready_for_cutover(await reconcile(args)))
        await self.drain()
        self.assertTrue(ready_for_cutover(await reconcile(args)))
        async with S.begin() as s:
            for model in (RagNode, NoteChunk):
                await s.execute(delete(model).where(model.note_id == self.key))
        self.assertEqual((await reconcile(args))["missing"], 2)

    async def test_only_exhaustive_queries_warn_about_relevant_pending_sources(self):
        await self.create()
        await self.drain()
        retrieve = configured_rag_service().retrieve
        question = "列出所有包含 HAZEL 的笔记"
        await notes.create_note(notes.NotePayload(title="其他笔记", content="包含无关任务"), self.user)
        clean = await retrieve(RagRequest(self.user.id, question))
        self.assertEqual((clean.retrieval_status, len(clean.sources)), ("matched", 1))
        await notes.create_note(notes.NotePayload(title="同主题", content="HAZEL bravo"), self.user)
        usual = await retrieve(RagRequest(self.user.id, "HAZEL"))
        self.assertEqual((usual.retrieval_status, len(usual.sources)), ("matched", 1))
        partial = await retrieve(RagRequest(self.user.id, question))
        self.assertEqual((partial.retrieval_status, len(partial.sources)), ("degraded", 1))
        self.assertIn("index_pending", partial.retrieval_reasons)
        self.assertNotIn("HAZEL bravo", partial.context_text)
        await self.drain()
        full = await retrieve(RagRequest(self.user.id, question))
        self.assertEqual((full.retrieval_status, len(full.sources)), ("matched", 2))
        self.assertTrue(all("HAZEL" in row["snippet"] for row in full.sources))

    async def test_status_is_scoped_and_never_fabricates_citations(self):
        self.enterContext(patch.object(cfg, "RAG_VECTOR_ENABLED", True))
        await self.create()
        retrieve = configured_rag_service().retrieve
        scoped = await retrieve(RagRequest(self.user.id, "无关词", note_id=self.key, limit_note_excerpts=True))
        self.assertIn("索引", scoped.context_text)
        self.assertIn(A, scoped.context_text)
        self.assertEqual(scoped.sources, [])
        self.assertEqual(scoped.retrieval_status, "index_pending")
        other = await retrieve(RagRequest(self.user.id, "HAZEL", note_id="another-note"))
        self.assertEqual(other.retrieval_status, "no_match")
        self.assertNotIn(A,other.context_text)
        await self.drain()
        with patch("app.rag.pipeline.retrieval.vector_retrieve", side_effect=TimeoutError):
            partial = await retrieve(RagRequest(self.user.id, "HAZEL alpha"))
        self.assertTrue(partial.sources)
        self.assertEqual(partial.retrieval_status, "degraded")
        self.assertIn("vector_timeout",partial.retrieval_reasons)
        async with S.begin() as db:
            (await db.get(RagIndexState, self.key)).status = "failed"
        failed = await retrieve(RagRequest(self.user.id, "HAZEL"))
        self.assertEqual(failed.sources, [])
        self.assertIn("index_failed", failed.retrieval_reasons)
        self.assertIn("重建", failed.context_text)
        self.assertNotIn(A, failed.context_text)
