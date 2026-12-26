from __future__ import annotations

import argparse
from backup_integrity import check_archive, inventory, pg_command, query, verify_tree
import hashlib
import json
import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_backup(backup_dir: Path) -> dict:
    manifest = json.loads((backup_dir / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("version") not in (1, 2):
        raise ValueError("unknown manifest")
    required = {"noteflow-postgres.dump", "config-schema.json", "attachments.tar.gz"}
    if manifest.get("paired") or manifest.get("memoryEngine") == "hindsight":
        required.add("hindsight-postgres.dump")
    if manifest["version"] == 2:
        required.add("attachments.json")
    names = [i["name"] for i in manifest["files"]]
    if set(names) != required or len(names) != len(required):
        raise ValueError("manifest missing required files or contains duplicates")
    for item in manifest["files"]:
        path = backup_dir / item["name"]
        if path.is_symlink() or not path.is_file() or not item["bytes"] or path.stat().st_size != item["bytes"] or _sha256(path) != item["sha256"]:
            raise RuntimeError(f"backup checksum mismatch: {item['name']}")
    if manifest.get("containsRuntimeSecrets") is not False:
        raise RuntimeError("backup manifest does not guarantee secret exclusion")
    check_archive(backup_dir, json.loads((backup_dir / "attachments.json").read_text())
                  if manifest["version"] == 2 else None)
    return manifest


def restore_database(
    backup_dir: Path, *, container: str, target_database: str, user: str, create: bool,
    attachment_target: Path, hindsight_container=None, hindsight_target_database=None,
) -> None:
    if not re.fullmatch(r"noteflow_(?:drill|restore)_[a-z0-9_]+", target_database):
        raise ValueError("target database must be an isolated noteflow_drill_* or noteflow_restore_* database")
    manifest = verify_backup(backup_dir)
    paired = manifest.get("paired") or manifest.get("memoryEngine") == "hindsight"
    if paired and not (hindsight_container and re.fullmatch(
            r"noteflow_(drill|restore)_[a-z0-9_]+", hindsight_target_database or "")):
        raise ValueError("paired target required")
    if attachment_target.is_symlink() or (attachment_target.exists() and any(attachment_target.iterdir())):
        raise ValueError("empty attachment target required")
    target = attachment_target.resolve()
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    if create:
        subprocess.run(
            pg_command(container) + ["createdb", "-U", user, target_database],
            cwd=ROOT, check=True, capture_output=True,
        )
    if query(container, user, target_database, "SELECT count(*) FROM pg_class WHERE relnamespace='public'::regnamespace") != "0":
        raise ValueError("target database is not empty")
    dump = (backup_dir / "noteflow-postgres.dump").read_bytes()
    subprocess.run(
        pg_command(container, stdin=True) + ["pg_restore", "-U", user, "-d", target_database, "--no-owner", "--single-transaction", "--exit-on-error"],
        cwd=ROOT, input=dump, check=True, capture_output=True,
    )

    info = inventory(container, user, target_database)
    if info["paired"] and not paired:
        raise ValueError("missing memory database")
    if manifest["version"] == 2 and (info["revision"] != manifest["revision"]
            or info["objects"] != json.loads((backup_dir / "attachments.json").read_text())):
        raise ValueError("restored database differs from manifest")
    check_archive(backup_dir, info["objects"] if manifest["version"] == 2 else None, target)
    verify_tree(target, info["objects"])
    if paired:
        from hindsight_db import hindsight_db
        hindsight_db("restore", container=hindsight_container, target=hindsight_target_database,
                     payload=(backup_dir / "hindsight-postgres.dump").read_bytes())


def main() -> int:
    parser = argparse.ArgumentParser(description="Restore a NoteFlow backup into an isolated database")
    parser.add_argument("--backup", required=True, type=Path)
    parser.add_argument("--target-database", required=True)
    parser.add_argument("--container", default="noteflow-postgres")
    parser.add_argument("--user", default="noteflow")
    parser.add_argument("--attachment-target", required=True, type=Path)
    parser.add_argument("--create", action="store_true")
    parser.add_argument("--hindsight-container", default=None)
    parser.add_argument("--hindsight-target-database", default=None)
    args = parser.parse_args()
    manifest = verify_backup(args.backup.resolve())
    if manifest.get('memoryEngine') == 'hindsight' and not (args.hindsight_container and args.hindsight_target_database):
        raise ValueError('This backup requires restoring its paired Hindsight database and NoteFlow controls together.')
    restore_database(
        args.backup.resolve(), container=args.container, target_database=args.target_database,
        user=args.user, create=args.create, attachment_target=args.attachment_target,
        hindsight_container=args.hindsight_container, hindsight_target_database=args.hindsight_target_database,
    )
    print(json.dumps({"restored": True, "targetDatabase": args.target_database, "verifiedBackupAt": manifest["createdAt"], "batch": manifest.get("batch")}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
