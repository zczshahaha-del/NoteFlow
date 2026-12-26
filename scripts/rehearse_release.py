"""Offline v1.0.3 upgrade, publication, recovery and rollback on disposable loopback PG."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
from uuid import uuid4

from backup_noteflow import create_backup
from restore_noteflow import restore_database
from backup_integrity import query

ROOT = Path(__file__).resolve().parents[1]
RELEASE = "4ad2442e8be9041c3a0bf335bd04a4cfd14de243"
OWNERS = ("alice", "bob")
BEFORE = "# HAZELALICE0\nHAZELALICE0 暂存件 0 放在白柜"
AFTER = BEFORE.replace("白柜", "蓝柜")


def require(value, message):
    if not value:
        raise RuntimeError(message)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


async def fixture(action):
    """Run with only the selected version of server/ on the import path."""
    from app.database import AsyncSessionLocal as S, engine
    from app.models.db import User, NoteAttachment, Note
    from app.routers import notes

    require(engine.url.host == "127.0.0.1" and engine.url.database == os.environ["DB_NAME"]
            and re.fullmatch(r"noteflow_drill_[a-f0-9]{12}_[abc]", engine.url.database),
            "unsafe drill database")
    try:
        if action == "seed":
            for owner in OWNERS:
                async with S.begin() as session:
                    session.add(User(id=owner, email=owner+"@example.invalid", display_name=owner))
                for n in range(3):
                    marker = f"HAZEL{owner.upper()}{n}"
                    await notes.create_note(notes.NotePayload(
                        id=f"{owner}-{n}", title=marker, content=f"# {marker}\n{marker} 暂存件 {n} 放在白柜"
                    ), SimpleNamespace(id=owner))
            blob = b"release drill"
            key = "alice/sample.txt"
            path = Path(os.environ["ATTACHMENT_STORAGE_ROOT"]) / key
            path.parent.mkdir(parents=True)
            path.write_bytes(blob)
            async with S.begin() as session:
                session.add(NoteAttachment(id="sample", user_id="alice", note_id="alice-0", file_name="sample.txt",
                    content_type="text/plain", size=len(blob), storage_key=key, sha256=hashlib.sha256(blob).hexdigest()))
        elif action in ("write", "replay"):
            # Only this known delta is compatible with the old API. No generic
            # rollback of arbitrary customer data is attempted here.
            delta = Path(os.environ["DRILL_DELTA"])
            content = AFTER if action == "write" else delta.read_text()
            require(content == AFTER, "unexpected delta")
            await notes.update_note("alice-0", notes.NoteUpdatePayload(
                content=content, expectedContentHash=digest(BEFORE)), SimpleNamespace(id="alice"))
            async with S() as session:
                persisted = (await session.get(Note, "alice-0")).content
                require(persisted == AFTER, "post-cutover edit was lost")
                if action == "write":
                    delta.write_text(persisted)
        elif action == "remove_index_rows":
            # Only in the disposable restored copy, after checking all citations.
            from sqlalchemy import delete
            from app.models.db import NoteChunk, RagNode
            async with S.begin() as session:
                for model in (NoteChunk, RagNode):
                    await session.execute(delete(model).filter_by(user_id="alice", note_id="alice-0"))
        elif action == "drain":
            from app.services.index_worker import _claim_and_run_one
            for _ in range(40):
                if not await _claim_and_run_one():
                    return
            raise RuntimeError("index queue did not drain")
        elif action in ("check", "check_delta"):
            from app.rag.service import RagRequest, configured_rag_service
            for owner in OWNERS:
                for n in range(3):
                    marker = f"HAZEL{owner.upper()}{n}"
                    key = f"{owner}-{n}"
                    expected = f"# {marker}\n{marker} 暂存件 {n} 放在白柜"
                    if key == "alice-0" and action == "check_delta":
                        expected = AFTER
                    result = await configured_rag_service().retrieve(RagRequest(user_id=owner, question=marker))
                    require(all(row["noteId"].startswith(owner + "-") for row in result.sources), "wrong owner")
                    require(any(row["noteId"] == key and row["sourceVersion"] == digest(expected)
                                and expected.splitlines()[-1] in row["snippet"] for row in result.sources),
                            f"missing or stale citation for {key}")
        else:
            raise ValueError("unknown fixture")
    finally:
        await engine.dispose()


def run_drill(tmp):
    previous = tmp / "release"
    previous.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", RELEASE, "server"], cwd=ROOT, check=True, stdout=archive)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            tar.extractall(previous, filter="data")
    prefix = "noteflow_drill_" + uuid4().hex[:12]
    source, restored, rollback = [prefix + "_" + x for x in "abc"]
    root = tmp / "files"
    user = os.environ["PGUSER"]
    targets = []
    env = dict(os.environ, ATTACHMENT_STORAGE_ROOT=str(root), DRILL_DELTA=str(tmp/"delta"),
               RAG_RERANK_ENABLED="false", RAG_REWRITE_ENABLED="false", RAG_VECTOR_ENABLED="false",
               EMBEDDING_PROVIDER="none", EMBEDDING_API_KEY="", DEEPSEEK_API_KEY="", RERANKER_API_KEY="",
               DASHSCOPE_API_KEY="", REDIS_ADDR="127.0.0.1:1", RAG_BM25_ENABLED="false")

    def run(db, *args, code=ROOT, expected=0):
        require(db in targets, "unknown database")
        result = subprocess.run([sys.executable, *args], cwd=code,
            env=dict(env, DB_NAME=db, PGDATABASE=db, PYTHONPATH=str(code/"server")),
            text=True, stdout=subprocess.PIPE)
        require(result.returncode == expected, f"{args[0]} returned {result.returncode} instead of {expected}")
        return result.stdout.strip()

    def stage(db, name, code=ROOT):
        run(db, str(Path(__file__).resolve()), name, code=code)

    def migrate(db, code=ROOT):
        run(db, "-m", "alembic", "-c", "server/alembic.ini", "upgrade", "head", code=code)

    def audit(db, ok):
        report = json.loads(run(db, "scripts/reconcile_note_indexes.py", "--verify-all", expected=0 if ok else 2))
        require(report["complete"] and report["scanned"] == 6, "partial inventory")
        return report

    def rebuild(db):
        for owner in OWNERS:
            info = json.loads(run(db, "scripts/reconcile_note_indexes.py", "--user-id", owner, "--apply",
                "--max-notes", "4", "--batch-size", "2", "--max-embedding-tokens", "0",
                "--cursor-file", str(tmp / ("cursor-" + owner))))
            require(info["queued"] == 6 and not info["tokens"], "unexpected rebuild cost or task count")
        report = audit(db, False)
        require(report["missing"] == 0 and report["inFlight"] == 12, "queued targets must not count as published")
        stage(db, "drain")
        audit(db, True)

    def snapshot(db):
        return query(None, user, db, """SELECT json_build_array(
            (SELECT json_agg(json_build_array(user_id,id,title,content) ORDER BY id) FROM notes),
            (SELECT json_agg(json_build_array(user_id,note_id,title,content) ORDER BY note_id,created_at)
             FROM note_versions))""")

    def backup(folder):
        return create_backup(tmp / folder, container=None, database=source, user=user,
                             attachment_root=root, memory_engine="local")

    def restore(folder, db):
        restore_database(tmp / folder, container=None, target_database=db, user=user,
                         create=False, attachment_target=tmp / db)
        require((tmp / db / "alice/sample.txt").read_bytes() == b"release drill", "attachment differs")

    try:
        for db in (source, restored, rollback):
            subprocess.run(["createdb", db], check=True)
            targets.append(db)
        migrate(source, previous)
        stage(source, "seed", previous)
        old = backup("old")
        require(old["revision"] == "20261123_0013", "unexpected release schema")
        initial = snapshot(source)
        migrate(source)
        require(snapshot(source) == initial and audit(source, False)["missing"] == 12, "migration-only check")
        rebuild(source)
        stage(source, "check")
        stage(source, "write")
        stage(source, "drain")
        audit(source, True)
        final = snapshot(source)
        require(initial != final, "missing post-cutover write")
        current = backup("candidate")
        restore("candidate", restored)
        require(snapshot(restored) == final, "candidate restore differs")
        audit(restored, True)
        stage(restored, "check_delta")
        stage(restored, "remove_index_rows")
        damaged = audit(restored, False)
        require(damaged["missing"] == damaged["incompleteArtifacts"] == 2, "missing index rows passed verification")
        restore("old", rollback)
        require(snapshot(rollback) == initial, "rollback base differs")
        stage(rollback, "replay", previous)
        require(snapshot(rollback) == final, "rollback lost new writes or history")
        migrate(rollback)
        rebuild(rollback)
        stage(rollback, "check_delta")
        require(snapshot(rollback) == final, "re-upgrade differs")
        print(json.dumps(dict(candidate=current["application"], revision=current["revision"],
            notes=6, repaired=12, citations=18, attachment=True, replayed=1, paidCalls=0)))
    finally:
        for db in targets:
            subprocess.run(["dropdb", db], check=True)


if __name__ == "__main__":
    require(os.getenv("NOTEFLOW_RUN_DB_TESTS") == "1" and os.getenv("DB_HOST") == "127.0.0.1"
            and os.getenv("DB_PORT", "").isdigit() and os.getenv("DB_USER"), "requires isolated loopback PG")
    os.environ.update(PGHOST="127.0.0.1", PGHOSTADDR="127.0.0.1", PGPORT=os.environ["DB_PORT"],
                      PGUSER=os.environ["DB_USER"], PGPASSWORD=os.environ["DB_PASSWORD"])
    if len(sys.argv) == 1:
        require(os.environ["DB_NAME"].endswith("_test"), "start with a disposable test environment")
        with tempfile.TemporaryDirectory() as folder:
            run_drill(Path(folder).resolve())
    else:
        asyncio.run(fixture(sys.argv[1]))
