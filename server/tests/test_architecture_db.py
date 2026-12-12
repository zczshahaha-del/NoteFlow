import asyncio
import os
import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import httpx
from sqlalchemy import delete, select

from app.database import AsyncSessionLocal as S, engine
from app.deps import get_current_user
from app.main import app
from app.models.db import IntegrationOutbox, User, UserSettings
from app.repositories.outbox import OutboxRepository


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "requires isolated database")
class ArchitectureDB(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        self.owners = []

    async def owner(self):
        uid = uuid4().hex
        self.owners.append(uid)
        async with S.begin() as s:
            s.add(User(id=uid, email=uid+"@example.invalid", display_name="test"))
        return uid

    async def asyncTearDown(self):
        async with S.begin() as s:
            await s.execute(delete(User).where(User.id.in_(self.owners)))

    async def test_concurrent_settings(self):
        from unittest.mock import patch
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for i in range(11):
                uid = await self.owner()
                with patch.dict(app.dependency_overrides, {get_current_user: lambda: SimpleNamespace(id=uid)}):
                    calls = [client.get("/api/settings") for _ in range(12)]
                    if i == 10:
                        calls.append(client.put("/api/settings", json={"memoryEnabled": False}))
                    self.assertEqual({r.status_code for r in await asyncio.gather(*calls)}, {200})
                    async with S() as s:
                        row = (await s.scalars(select(UserSettings).filter_by(user_id=uid))).one()
                        self.assertEqual(row.memory_enabled, i != 10)
