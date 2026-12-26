"""Version 3 is one manifest line followed by ordered, byte-exact JSON volumes.

An upload is private to one owner and request. Unlinked files disappear on
process exit. Callers can resend any part after a timeout or restart.
"""
import asyncio
from dataclasses import dataclass, field
import hashlib
import json
from tempfile import TemporaryFile
from typing import BinaryIO, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.services.knowledge_backup import MAX_ARCHIVE_BYTES, VolumeBackup

PART_BYTES = 8 * 1024 * 1024
MAX_HEADER = 4096
TTL = 900


class Part(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    size: int = Field(gt=0, le=PART_BYTES)
    sha256: str = Field(pattern="^[a-f0-9]{64}$")


class Manifest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    format: Literal["noteflow-volumes"]
    version: Literal[3]
    sha256: str = Field(pattern="^[a-f0-9]{64}$")
    parts: list[Part] = Field(min_length=1, max_length=MAX_ARCHIVE_BYTES // PART_BYTES)


def pack(backup: VolumeBackup):
    raw = backup.model_dump_json().encode()
    if len(raw) > MAX_ARCHIVE_BYTES:
        raise ValueError("备份超过 96 MiB，未截断数据")
    parts = []
    for start in range(0, len(raw), PART_BYTES):
        chunk = memoryview(raw)[start:start+PART_BYTES]
        parts.append({"size": len(chunk), "sha256": hashlib.sha256(chunk).hexdigest()})
    header = dict(format="noteflow-volumes", version=3, sha256=hashlib.sha256(raw).hexdigest(), parts=parts)
    return json.dumps(header, separators=(",", ":")).encode() + b"\n" + raw


@dataclass
class Upload:
    request_id: str
    manifest: Manifest
    file: BinaryIO = field(default_factory=TemporaryFile)
    received: set[int] = field(default_factory=set)
    timer: asyncio.TimerHandle | None = None


_uploads: dict[str, Upload] = {}


def discard(owner, upload):
    if _uploads.get(owner) is upload:
        _uploads.pop(owner)
        upload.file.close()
        if upload.timer:
            upload.timer.cancel()


def accept(owner: str, request_id: str, index: int, body: bytearray):
    """All mutations are synchronous on the API event loop, no interleaved awaits."""
    header, sep, part = body.partition(b"\n")
    if not sep or len(header) > MAX_HEADER:
        raise ValueError("备份清单无效")
    manifest = Manifest.model_validate_json(header)
    if not 0 <= index < len(manifest.parts):
        raise ValueError("备份卷号无效")
    expected = manifest.parts[index]
    if len(part) != expected.size or hashlib.sha256(part).hexdigest() != expected.sha256:
        raise ValueError("备份分卷校验失败")
    upload = _uploads.get(owner)
    if upload and upload.request_id != request_id:
        # One active import per account. Interleaving cannot combine two sets.
        discard(owner, upload)
        upload = None
    if not upload:
        if len(_uploads) >= 8:
            raise ValueError("导入繁忙，请稍后再试")
        upload = _uploads[owner] = Upload(request_id, manifest)
        upload.timer = asyncio.get_running_loop().call_later(TTL, discard, owner, upload)
    if upload.manifest != manifest:
        raise ValueError("同一请求的清单不一致")
    upload.file.seek(sum(p.size for p in manifest.parts[:index]))
    upload.file.write(part)
    upload.received.add(index)
    return sorted(upload.received)


def assemble(owner: str, request_id: str, header: bytearray) -> VolumeBackup:
    if len(header) > MAX_HEADER:
        raise ValueError("备份清单过长")
    manifest = Manifest.model_validate_json(header)
    upload = _uploads.get(owner)
    if (not upload or upload.request_id != request_id or upload.manifest != manifest
            or len(upload.received) != len(manifest.parts)):
        raise ValueError("分卷缺失或已过期，请重新上传全部分卷")
    try:
        upload.file.seek(0)
        raw = upload.file.read(MAX_ARCHIVE_BYTES + 1)
        if len(raw) > MAX_ARCHIVE_BYTES or hashlib.sha256(raw).hexdigest() != manifest.sha256:
            raise ValueError("备份整体校验失败")
        return VolumeBackup.model_validate_json(raw)
    finally:
        discard(owner, upload)
