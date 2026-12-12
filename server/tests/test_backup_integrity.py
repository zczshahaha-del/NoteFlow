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
