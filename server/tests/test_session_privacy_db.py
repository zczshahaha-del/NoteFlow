import os
import unittest
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from sqlalchemy import delete

from app.config import cfg
from app.database import AsyncSessionLocal as S, engine
from app.main import app
from app.models.db import User, UserSession
from app.routers import auth
from app.utils import create_token


@unittest.skipUnless(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1", "needs isolated PostgreSQL")
class SessionPrivacy(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertTrue(engine.url.database.endswith("_test"))
        await engine.dispose()
        self.addAsyncCleanup(engine.dispose)
        self.owner = uuid4().hex
        self.old = self.owner+"@example.org"
        self.new = "next"+self.old
        self.ids = [uuid4().hex, uuid4().hex]
        async with S.begin() as db:
            db.add(User(id=self.owner, email=self.old, email_verified_at=datetime.utcnow(), display_name="test"))
            await db.flush()
            db.add_all(UserSession(id=sid, user_id=self.owner, expires_at=datetime.utcnow()+timedelta(days=1))
                       for sid in self.ids)
        self.codes = {}
        async def deliver(email, code, purpose):
            self.codes[email] = code
            return True
        self.enterContext(patch.object(auth, "deliver_email_code", deliver))
        self.enterContext(patch.object(cfg, "AUTH_EMAIL_WEBHOOK_URL", ""))
        self.enterContext(patch.object(cfg, "SMTP_HOST", ""))
        self.api = await self.enterAsyncContext(httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                                                  base_url="https://test"))
        self.use(0)

    def use(self, device):
        self.api.cookies.clear()
        self.api.cookies.set(cfg.AUTH_COOKIE_NAME, create_token(self.owner, self.old, "test", self.ids[device]))

    async def asyncTearDown(self):
        async with S.begin() as db:
            await db.execute(delete(User).where(User.id == self.owner))

    async def test_late_logout_never_revokes_new_cookie(self):
        self.use(1)
        late = await self.api.post("/api/auth/logout", json={"sessionId": self.ids[0]})
        self.assertEqual(late.status_code, 409)
        self.assertNotIn("set-cookie", late.headers)
        self.assertEqual((await self.api.get("/api/auth/me")).status_code, 200)
        self.use(0)
        for _ in range(2):
            ok = await self.api.post("/api/auth/logout", json={"sessionId": self.ids[0]})
            self.assertEqual(ok.status_code, 200)
            self.assertNotIn("set-cookie", ok.headers)
        self.assertEqual((await self.api.get("/api/auth/me")).status_code, 401)

    async def test_new_address_alone_cannot_change_login(self):
        request = await self.api.post("/api/auth/email-change/request", json={"email": self.new})
        self.assertEqual(request.status_code, 200)
        body = {"email": self.new, "code": self.codes[self.new]}
        unverified = await self.api.post("/api/auth/email-change/confirm", json=body)
        self.assertIn(unverified.status_code, (400,422))
        async with S() as db:
            self.assertEqual((await db.get(User, self.owner)).email, self.old)
        self.assertIn(self.old, self.codes)
        body["oldCode"] = self.codes[self.old]
        self.use(1)
        self.assertEqual((await self.api.post("/api/auth/email-change/confirm", json=body)).status_code, 400)
        self.use(0)
        with patch.object(auth, "notify_email_change", AsyncMock(return_value=True)) as notice:
            ok = await self.api.post("/api/auth/email-change/confirm", json=body)
            self.assertEqual(ok.status_code, 200, ok.text)
            notice.assert_awaited_once_with(self.old)
        self.assertEqual(ok.json()["sessionId"], self.ids[0])
        self.assertEqual(ok.json()["user"]["email"], self.new)
        self.use(1)
        self.assertEqual((await self.api.get("/api/auth/me")).status_code, 401)
