import hashlib
import io
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
from backup_integrity import verify_tree, check_archive


class BackupIntegrity(unittest.TestCase):
    def test_byte_and_missing_volume(self):
        obj = dict(key='a', bytes=1, sha256=hashlib.sha256(b'a').hexdigest())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            verify_tree(root, [])
            with self.assertRaises(ValueError):
                verify_tree(root/'absent', [obj])
            (root / 'a').write_bytes(b'b')
            with self.assertRaises(ValueError):
                verify_tree(root, [obj])
            (root / 'a').write_bytes(b'a')
            verify_tree(root, [obj])

    def test_archive_rejects_missing_duplicate_and_escape(self):
        obj = dict(key='a', bytes=1, sha256=hashlib.sha256(b'a').hexdigest())
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for names in ([], ['a', 'a'], ['../a'], ['/a'], ['a']):
                with tarfile.open(root / 'attachments.tar.gz', 'w:gz') as tar:
                    for name in names:
                        item = tarfile.TarInfo('attachments/' + name)
                        item.size = 1
                        tar.addfile(item, io.BytesIO(b'a'))
                if names == ['a']:
                    check_archive(root, [obj])
                else:
                    with self.assertRaises(ValueError):
                        check_archive(root, [obj])

    def test_release_gate_distinguishes_enqueued_from_published(self):
        from reconcile_note_indexes import ready_for_cutover
        good = dict(complete=True, scanned=6, missing=0, unpublished=0, inFlight=0, failed=1)
        self.assertTrue(ready_for_cutover(good))  # historical failure superseded by current publication
        for change in (dict(complete=False), dict(unpublished=1), dict(inFlight=1),
                       dict(stale=1), dict(missing=1), dict(unknown=1), dict(paused=1)):
            self.assertFalse(ready_for_cutover({**good, **change}))

    def test_local_drill_never_silently_switches_docker_to_host(self):
        from backup_integrity import pg_command
        from unittest.mock import patch
        self.assertEqual(pg_command("pg", stdin=True), ["docker", "exec", "-i", "pg"])
        with patch.dict("os.environ", PGHOST="another-host", NOTEFLOW_RUN_DB_TESTS="1"):
            with self.assertRaises(ValueError):
                pg_command(None)
