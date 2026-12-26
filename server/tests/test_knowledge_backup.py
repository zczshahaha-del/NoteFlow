from datetime import datetime
import asyncio
import base64
import hashlib
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from fastapi import FastAPI
import httpx
from sqlalchemy import select, func
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.db import Note, NoteCategory, NoteVersion, NoteAttachment, IntegrationOutbox
from app.routers import knowledge_backup as routes
from app.services import knowledge_backup as service
from tests import test_attachment_recovery as fixture


class KnowledgeBackupTest(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = fixture.AttachmentRecoveryTest.asyncSetUp
    asyncTearDown = fixture.AttachmentRecoveryTest.asyncTearDown
    headers = fixture.AttachmentRecoveryTest.headers
    drain = fixture.AttachmentRecoveryTest.drain

    async def seed(self):
        self.backup_patch=patch.object(service,'AsyncSessionLocal',self.sessions);self.backup_patch.start();self.patches.append(self.backup_patch)
        date=datetime(2020,1,2,3,4,5)
        async with self.sessions() as s:
            s.add(NoteCategory(id='parent',user_id='owner',name='父目录',sort_order=3,created_at=date))
            await s.flush()
            s.add(NoteCategory(id='child',user_id='owner',name='子目录',parent_id='parent',created_at=date));await s.flush()
            s.add(Note(id='original-note',user_id='owner',title='备份正文',content='正文',category_id='child',tags=['标签'],
                       is_pinned=True,is_favorite=True,created_at=date,updated_at=date));await s.flush()
            s.add(NoteVersion(id='old-version',user_id='owner',note_id='original-note',title='旧标题',content='旧正文',created_at=date))
            await s.commit()
        item=await self.service.create(user_id='owner',note_id='original-note',file_name='attachment.txt',content_type='text/plain',content=b'portable')
        async with self.sessions() as s:
            note=await s.get(Note,'original-note');note.content=f'正文 [附件](/api/attachments/{item.id}/content?sig=abcdef)';await s.commit()
        return item

    async def test_roundtrip_preserves_hierarchy_metadata_versions_and_portable_attachment(self):
        await self.seed()
        backup=await service.export_knowledge('owner')
        result=await service.import_knowledge('other',backup,'request-1')
        self.assertEqual(result['notesCreated'],1);self.assertEqual(result['attachmentsCreated'],1)
        self.assertNotEqual(result['selectedNoteId'],'original-note')
        async with self.sessions() as s:
            note=await s.get(Note,result['selectedNoteId'])
            self.assertTrue(note.is_pinned and note.is_favorite);self.assertEqual(note.tags,['标签']);self.assertEqual(note.created_at.year,2020)
            child=await s.get(NoteCategory,note.category_id);parent=await s.get(NoteCategory,child.parent_id)
            self.assertEqual((child.name,parent.name),('子目录','父目录'));self.assertEqual(parent.sort_order,3)
            version=await s.scalar(select(NoteVersion).where(NoteVersion.user_id=='other'));self.assertEqual(version.content,'旧正文')
            attachment=await s.scalar(select(NoteAttachment).where(NoteAttachment.user_id=='other'))
            self.assertIn(f'/api/attachments/{attachment.id}/content',note.content);self.assertNotIn('?sig=',note.content)
            self.assertEqual((Path(self.folder.name)/attachment.storage_key).read_bytes(),b'portable')
        again=await service.export_knowledge('other');self.assertEqual(again.notes[0].title,'备份正文');self.assertEqual(len(again.attachments),1)
        self.assertNotIn('user_id',again.model_dump_json());self.assertNotIn('storage_key',again.model_dump_json())

    async def test_retry_does_not_duplicate_and_empty_destination_preserves_note_ids(self):
        await self.seed();backup=await service.export_knowledge('owner')
        # A backup with independent IDs represents restore to a genuinely empty destination.
        backup.notes[0].id='portable-note';backup.versions[0].noteId='portable-note';backup.attachments[0].noteId='portable-note'
        result=await service.import_knowledge('other',backup,'same-request')
        self.assertEqual(result['selectedNoteId'],'portable-note')
        self.assertEqual(await service.import_knowledge('other',backup,'same-request'),result)
        async with self.sessions() as s:
            self.assertEqual(await s.scalar(select(func.count()).select_from(Note).where(Note.user_id=='other')),1)
        reserved=backup.model_copy(deep=True);reserved.notes[0].id='__proto__';reserved.versions[0].noteId='__proto__';reserved.attachments[0].noteId='__proto__'
        safe=await service.import_knowledge('other',reserved,'reserved-key')
        self.assertNotEqual(safe['selectedNoteId'],'__proto__')
        backup.notes[0].content='different'
        with self.assertRaises(ValueError):await service.import_knowledge('other',backup,'same-request')

    async def test_slow_staging_does_not_hold_directory_or_duplicate_import(self):
        if self.engine.dialect.name != 'postgresql':
            self.skipTest('needs concurrent PostgreSQL transactions')
        await self.seed()
        package = await service.export_knowledge('owner')
        storage = service.build_object_storage(self.folder.name)
        entered, release = asyncio.Event(), asyncio.Event()
        put = storage.put

        async def slow_once(key, data):
            if not entered.is_set():
                entered.set()
                await release.wait()
            await put(key, data)

        async def restore():
            return await service.import_knowledge('other', package, 'overlap')

        with patch.object(service, 'build_object_storage', return_value=storage), patch.object(storage, 'put', slow_once):
            first = asyncio.create_task(restore())
            try:
                await asyncio.wait_for(entered.wait(), 5)
                second = await asyncio.wait_for(restore(), 4)
            finally:
                release.set()
                original = await asyncio.wait_for(first, 5)
        self.assertEqual(original, second)
        # Dispatch only the redundant upload cleanup. The attachment fixture
        # deliberately has no search tables for the committed import's index job.
        async with self.sessions.begin() as db:
            cleanup = (await db.scalars(select(IntegrationOutbox).filter_by(status="attachment_pending"))).one()
            await fixture.dispatch_outbox(db, cleanup)
            await fixture.OutboxRepository(db).succeed(cleanup)
        exported = await service.export_knowledge('other')
        self.assertEqual((len(exported.notes), len(exported.attachments)), (1, 1))
        self.assertEqual(len(list((Path(self.folder.name)/'other').glob('*'))), 1)

    async def test_commit_failure_rolls_back_entire_import_and_worker_cleans_files(self):
        await self.seed();backup=await service.export_knowledge('owner')
        original=AsyncSession.commit;count=0
        async def fail_second(s):
            nonlocal count
            count+=1
            if count==2:raise RuntimeError('synthetic final SQL failure')
            return await original(s)
        with patch.object(AsyncSession,'commit',fail_second):
            with self.assertRaises(RuntimeError):await service.import_knowledge('other',backup,'rollback')
        async with self.sessions() as s:
            for model in (Note,NoteCategory,NoteVersion,NoteAttachment):
                self.assertEqual(await s.scalar(select(func.count()).select_from(model).where(model.user_id=='other')),0)
        await self.drain()
        self.assertFalse([p for p in (Path(self.folder.name)/'other').glob('*') if p.is_file()])

    async def test_bad_checksum_cycle_and_unknown_references_do_not_write(self):
        await self.seed();backup=await service.export_knowledge('owner')
        bad=backup.model_copy(deep=True);bad.attachments[0].sha256='0'*64
        with self.assertRaises(ValueError):await service.import_knowledge('other',bad,'bad')
        value=backup.model_dump(mode='json');value['categories'][0]['parentId']=value['categories'][0]['id']
        with self.assertRaises(ValueError):service.KnowledgeBackup.model_validate(value)
        value=backup.model_dump(mode='json');value['notes'][0]['categoryId']='missing'
        with self.assertRaises(ValueError):service.KnowledgeBackup.model_validate(value)
        value=backup.model_dump(mode='json');value['versions'][0]['noteId']=''
        with self.assertRaises(ValueError):service.KnowledgeBackup.model_validate(value)
        async with self.sessions() as s:
            self.assertEqual(await s.scalar(select(func.count()).select_from(Note).where(Note.user_id=='other')),0)

    async def test_import_and_upload_reject_mismatched_image_before_writing(self):
        from app.routers import attachments
        await self.seed()
        app = FastAPI()
        app.include_router(routes.router, prefix="/api")
        app.include_router(attachments.router, prefix="/api")
        archive = (await service.export_knowledge("owner")).model_dump(mode="json")
        item = archive["attachments"][0]
        item.update(fileName="report.png", contentType="image/png", data=base64.b64encode(b"plain").decode(),
                    sha256=hashlib.sha256(b"plain").hexdigest())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            headers = self.headers("other")
            uploaded = await client.post("/api/attachments", content=b"plain", headers={
                **headers, "X-File-Name": "report.png", "X-Content-Type": "image/png",
                "Content-Type": "application/octet-stream"})
            imported = await client.post("/api/knowledge-backup/import", json=archive,
                                         headers={**headers, "X-Import-Id": "invalid-image"})
            self.assertEqual([uploaded.status_code, imported.status_code], [415, 415])
        async with self.sessions() as db:
            self.assertIsNone(await db.scalar(select(NoteAttachment).filter_by(user_id="other")))
            self.assertIsNone(await db.scalar(select(Note).filter_by(user_id="other")))

    async def test_missing_attachment_refuses_incomplete_export(self):
        item=await self.seed();await self.service.storage.delete(item.storage_key)
        with self.assertRaises(FileNotFoundError):await service.export_knowledge('owner')

    async def test_routes_validate_auth_and_archive_before_accepting(self):
        await self.seed();app=FastAPI();app.include_router(routes.router,prefix='/api')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as client:
            self.assertEqual((await client.get('/api/knowledge-backup')).status_code,401)
            export=await client.get('/api/knowledge-backup',headers=self.headers());self.assertEqual(export.status_code,200)
            self.assertEqual(export.headers['cache-control'],'private, no-store')
            response=await client.post('/api/knowledge-backup/import',headers={**self.headers('other'),'X-Import-Id':'route-test'},json=export.json())
            self.assertEqual(response.status_code,200,response.text);self.assertTrue(response.json()['ok'])
            bad=await client.post('/api/knowledge-backup/import',headers={**self.headers(),'X-Import-Id':'bad'},json={'notes':[{'title':'invalid'}]})
            self.assertEqual(bad.status_code,422)

    async def test_large_library_independent_markdown_and_complete_snapshot(self):
        await self.seed()
        async with self.sessions.begin() as s:
            s.add_all(Note(id=f'n{i}', user_id='owner', title=f'T{i}', content='text') for i in range(500))
        app = FastAPI()
        app.include_router(routes.router, prefix='/api')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                    headers=self.headers()) as client:
            self.assertEqual((await client.get('/api/knowledge-backup')).status_code, 409)
            result = await client.get('/api/knowledge-backup?volumes=true')
            self.assertEqual(result.status_code, 200)
            self.assertEqual(json.loads(result.content.split(b'\n', 1)[1])['version'], 3)
            async with self.sessions() as s:
                obj = await s.scalar(select(NoteAttachment))
                Path(self.folder.name, obj.storage_key).unlink()
            result = await client.get('/api/knowledge-backup/markdown')
            self.assertEqual(result.status_code, 200)
            self.assertEqual(len(result.json()['notes']), 501)
            self.assertFalse(result.json().get('versions') or result.json().get('attachments'))
            scoped = await client.get('/api/knowledge-backup/markdown?noteId=original-note')
            self.assertEqual([n['id'] for n in scoped.json()['notes']], ['original-note'])
            self.assertEqual((await client.get('/api/knowledge-backup?volumes=true')).status_code, 409)

    async def test_large_history_exceeds_v2_bytes_but_fits_volumes(self):
        await self.seed()
        async with self.sessions.begin() as s:
            s.add_all(NoteVersion(id=f'v{i}', note_id='original-note', user_id='owner', title='旧',
                                  content='v'*6100) for i in range(4500))
        app = FastAPI()
        app.include_router(routes.router, prefix='/api')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                    headers=self.headers()) as client:
            self.assertEqual((await client.get('/api/knowledge-backup')).status_code, 409)
            result = await client.get('/api/knowledge-backup?volumes=true')
            self.assertEqual(result.status_code, 200)
            manifest, raw = result.content.split(b'\n', 1)
            self.assertGreater(len(json.loads(manifest)['parts']), 1)
            self.assertEqual(len(json.loads(raw)['versions']), 4501)

    async def test_parts_are_owner_scoped_checked_and_atomic(self):
        from app.services import backup_volumes as volumes
        await self.seed()
        snapshot = await service.export_knowledge("owner", volumes=True)
        with patch.object(volumes, "PART_BYTES", 512):
            header, raw = volumes.pack(snapshot).split(b"\n", 1)
        pieces = [raw[i:i+512] for i in range(0, len(raw), 512)]
        self.assertGreater(len(pieces), 1)
        app = FastAPI()
        app.include_router(routes.router, prefix="/api")
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            async def send(index=None, *, owner="other", data=None):
                query = "commit=true" if index is None else f"part={index}"
                body = header if index is None else header+b"\n"+(pieces[index] if data is None else data)
                return await client.post("/api/knowledge-backup/import?"+query, content=body,
                                         headers={**self.headers(owner), "X-Import-Id": "transfer"})

            self.assertEqual((await send(0, data=b"bad")).status_code, 422)
            for i in reversed(range(1, len(pieces))):
                self.assertEqual((await send(i)).status_code, 200)
            self.assertEqual((await send()).status_code, 422)
            async with self.sessions() as db:
                self.assertEqual(await db.scalar(select(func.count()).select_from(Note).filter_by(user_id="other")), 0)
            self.assertEqual((await send(0)).status_code, 200)
            self.assertEqual((await send(0)).status_code, 200)
            self.assertEqual((await send(owner="owner")).status_code, 422)
            ok = await send()
            self.assertEqual(ok.status_code, 200, ok.text)
            self.assertEqual(ok.json()["attachmentsCreated"], 1)
            for i in range(len(pieces)):
                await send(i)
            self.assertEqual((await send()).json(), ok.json())
            async with self.sessions() as db:
                self.assertEqual(await db.scalar(select(func.count()).select_from(Note).filter_by(user_id="other")), 1)
                self.assertEqual(await db.scalar(select(func.count()).select_from(NoteVersion).filter_by(user_id="other")), 1)
                self.assertEqual(await db.scalar(select(func.count()).select_from(NoteAttachment).filter_by(user_id="other")), 1)
            self.assertNotIn("other", volumes._uploads)
