"""PostgreSQL metadata is authoritative. Never follow links in an archive."""
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
from pathlib import PurePosixPath


def pg_command(container, *, stdin=False):
    # Only the synthetic rehearsal calls these helpers without Docker.
    if container is None:
        if os.getenv('PGHOST') != '127.0.0.1' or os.getenv('NOTEFLOW_RUN_DB_TESTS') != '1':
            raise ValueError('local PostgreSQL requires the isolated test environment')
        return []
    return ['docker', 'exec', *(['-i'] if stdin else []), container]


def query(container, user, database, sql):
    command = pg_command(container) + ['psql', '-XAt', '-v', 'ON_ERROR_STOP=1',
               '-U', user, '-d', database, '-c', sql]
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout.strip()


def inventory(container, user, database):
    # 0013/0014 have no attempt table yet. A cleanup job can outlive its
    # source and deliberately contains no provider data in its payload.
    has_attempts = query(container, user, database,
                         "SELECT to_regclass('public.memory_write_attempts') IS NOT NULL") == "t"
    attempts = """OR EXISTS(SELECT 1 FROM memory_write_attempts WHERE engine='hindsight'
                             AND status IN ('prepared','executing','cleanup_pending'))""" if has_attempts else ""
    raw = query(container, user, database, f"""
        SELECT json_build_object('revision', (SELECT version_num FROM alembic_version),
        'paired', EXISTS(SELECT 1 FROM memory_sources WHERE engine='hindsight' AND status != 'deleted')
            OR EXISTS(SELECT 1 FROM integration_outbox o
                       LEFT JOIN memory_sources m ON o.aggregate_id=m.id AND o.user_id=m.user_id
                       WHERE o.topic LIKE 'memory.%' AND o.status NOT IN ('succeeded','cancelled')
                       AND (o.payload->>'engine'='hindsight' OR m.engine='hindsight')) {attempts},
        'objects', COALESCE((SELECT json_agg(json_build_object('key',storage_key,'bytes',size,'sha256',sha256)
          ORDER BY storage_key) FROM note_attachments),'[]'::json))
    """)
    return json.loads(raw)


def checksum(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        h.update(chunk)
    return h.hexdigest()


def safe_path(root, key):
    path = PurePosixPath(key)
    if not path.parts or path.is_absolute() or '..' in path.parts or str(path) != key or '\\' in key:
        raise ValueError('invalid attachment key')
    result = root / key
    if result.resolve() != result or root not in result.parents:
        raise ValueError('attachment path crosses a link')
    return result


def verify_tree(root, objects):
    if not root.is_dir() or root.is_symlink():
        raise ValueError('missing attachment root')
    for obj in objects:
        path = safe_path(root, obj['key'])
        if not path.is_file() or path.stat().st_size != obj['bytes']:
            raise ValueError('attachment missing or wrong size')
        with path.open('rb') as stream:
            if checksum(stream) != obj['sha256']:
                raise ValueError('attachment content differs from database')


def check_archive(folder, objects, target=None):
    expected = {row['key']: row for row in objects} if objects is not None else None
    if expected is not None and len(expected) != len(objects):
        raise ValueError('duplicate attachment metadata')
    seen = set()
    with tarfile.open(folder / 'attachments.tar.gz', 'r:gz') as archive:
        for entry in archive:
            if entry.isdir() and expected is None:
                continue
            if not entry.isfile() or not entry.name.startswith('attachments/'):
                raise ValueError('invalid archive entry')
            key = entry.name[len('attachments/'):]
            dest = safe_path(target or folder, key)
            if key in seen:
                raise ValueError('duplicate attachment')
            seen.add(key)
            if expected is not None:
                item = expected.get(key)
                if (not item or item['bytes'] != entry.size or
                        checksum(archive.extractfile(entry)) != item['sha256']):
                    raise ValueError('unexpected or corrupt attachment')
            if target:
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with open(dest, 'xb', opener=lambda p, flags: os.open(p, flags, 0o600)) as out:
                    shutil.copyfileobj(archive.extractfile(entry), out)
        if expected is not None and seen != set(expected):
            raise ValueError('missing attachment in backup')
