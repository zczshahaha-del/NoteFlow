from __future__ import annotations

import argparse
import os
import tempfile
import uuid
from backup_integrity import inventory, pg_command, verify_tree
import hashlib
import json
import subprocess
import tarfile
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _run(command: list[str], *, binary: bool = False, input_data=None):
    return subprocess.run(
        command,
        cwd=ROOT,
        input=input_data,
        capture_output=True,
        text=not binary,
        check=True,
    )


def create_backup(output_dir: Path, *, container, database, user, attachment_root, memory_engine,
                  hindsight_container=None):
    from restore_noteflow import verify_backup
    root = Path(attachment_root).resolve(strict=True)
    configured = os.getenv("ATTACHMENT_STORAGE_ROOT")
    if configured and Path(configured).resolve() != root:
        raise ValueError("attachment source does not match configuration")
    if output_dir.exists() or root in output_dir.resolve().parents:
        raise ValueError("choose a new backup location outside the source")
    info = inventory(container, user, database)
    if memory_engine not in ("hindsight", "local", "legacy", "mem0"):
        raise ValueError("unknown memory engine")
    if (memory_engine == "hindsight" or info["paired"]) and not hindsight_container:
        raise ValueError("paired Hindsight database required")
    verify_tree(root, info["objects"])
    output_dir.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output_dir.parent) as tmp:
        stage = Path(tmp) / "backup"
        stage.mkdir(mode=0o700)
        _write(stage, container, database, user, root, memory_engine, hindsight_container, info)
        manifest = verify_backup(stage)
        if inventory(container, user, database) != info:
            raise ValueError("source changed during backup")
        stage.rename(output_dir)
    return manifest


def _write(output_dir, container, database, user, attachment_root, memory_engine, hindsight_container, info):
    dump_path = output_dir / "noteflow-postgres.dump"
    dump = _run(
        pg_command(container) + ["pg_dump", "-U", user, "-d", database, "-Fc", "--no-owner"],
        binary=True,
    )
    dump_path.write_bytes(dump.stdout)

    listing = output_dir / "attachments.json"
    listing.write_text(json.dumps(info["objects"]))
    keys = {obj["key"] for obj in info["objects"]}
    attachment_path = output_dir / "attachments.tar.gz"
    with tarfile.open(attachment_path, "w:gz") as archive:
        for key in sorted(keys):
            archive.add(attachment_root / key, arcname="attachments/" + key, recursive=False)

    config_path = output_dir / "config-schema.json"
    config_files = [ROOT / ".env.example", ROOT / "server" / ".env.example"]
    config_schema = {
        "note": "Only variable names and example-file hashes are backed up; runtime secret values are excluded.",
        "files": [],
    }
    for path in config_files:
        keys = []
        for line in path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if stripped and not stripped.startswith("#") and "=" in stripped:
                keys.append(stripped.split("=", 1)[0])
        config_schema["files"].append(
            {"path": str(path.relative_to(ROOT)), "sha256": _sha256(path), "keys": sorted(set(keys))}
        )
    config_path.write_text(json.dumps(config_schema, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    files = [dump_path, attachment_path, config_path, listing]
    if hindsight_container:
        from hindsight_db import hindsight_db
        memory_dump = output_dir / "hindsight-postgres.dump"
        memory_dump.write_bytes(hindsight_db('backup', container=hindsight_container))
        memory_dump.chmod(0o600)
        files.append(memory_dump)
    manifest = {
        "version": 2, "batch": uuid.uuid4().hex,
        "application": _run(["git", "rev-parse", "HEAD"]).stdout.strip(),
        "revision": info["revision"], "paired": bool(hindsight_container),
        "unreferenced": sum(1 for f in attachment_root.rglob("*") if f.is_file()
                            and str(f.relative_to(attachment_root)) not in keys),
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "database": database,
        "container": container,
        "files": [
            {"name": path.name, "bytes": path.stat().st_size, "sha256": _sha256(path)} for path in files
        ],
        "containsRuntimeSecrets": False,
        "memoryEngine": memory_engine,
        "consistency": "Run while NoteFlow API/workers are stopped; restore both databases from the same backup.",
    }
    (output_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="Create a verified NoteFlow PostgreSQL/attachment/config-schema backup")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--container", default="noteflow-postgres")
    parser.add_argument("--database", default="noteflow")
    parser.add_argument("--user", default="noteflow")
    parser.add_argument("--hindsight-container")
    parser.add_argument("--attachment-root", type=Path, required=True)
    parser.add_argument("--memory-engine", required=True)
    args = parser.parse_args()
    manifest = create_backup(args.output.resolve(), container=args.container, database=args.database, user=args.user,
                             hindsight_container=args.hindsight_container, attachment_root=args.attachment_root, memory_engine=args.memory_engine)
    print(json.dumps(manifest, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
