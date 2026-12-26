"""Validate names and media consistently for uploads, imports and readback."""
import mimetypes
import re
from pathlib import Path
from urllib.parse import unquote


class UnsupportedAttachment(ValueError):
    pass


def safe_filename(value: str) -> str:
    name = Path(unquote(value).strip().replace("\\", "/")).name
    name = re.sub(r"[^\w.()\-\u4e00-\u9fff ]+", "-", name).strip(" .-")
    return (name or "attachment")[:180]


def validated_content_type(file_name: str, claimed: str | None, content: bytes) -> str:
    content_type = (claimed or mimetypes.guess_type(file_name)[0] or "application/octet-stream").split(";", 1)[0].strip().lower()
    allowed = {"application/octet-stream", "application/pdf", "application/zip", "text/plain", "text/markdown", "text/csv", "image/png", "image/jpeg", "image/gif", "image/webp"}
    active_extensions = {".html", ".htm", ".xhtml", ".svg", ".xml", ".js", ".mjs"}
    if content_type in {"text/html", "application/xhtml+xml", "image/svg+xml", "text/javascript", "application/javascript", "text/xml", "application/xml"} or Path(file_name).suffix.lower() in active_extensions:
        raise UnsupportedAttachment("unsupported or active attachment type")
    if re.search(rb"<(?:!doctype\s+html|html|svg|script)\b", content[:4096].lstrip().lower()):
        raise UnsupportedAttachment("active HTML/SVG attachments are not allowed")
    image_checks = {
        "image/png": content.startswith(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg": content.startswith(b"\xff\xd8\xff"),
        "image/gif": content.startswith((b"GIF87a", b"GIF89a")),
        "image/webp": content.startswith(b"RIFF") and content[8:12] == b"WEBP",
    }
    if content_type in image_checks and not image_checks[content_type]:
        raise UnsupportedAttachment("image content does not match its type")
    # Unknown document formats remain downloadable without trusting their MIME.
    return content_type if content_type in allowed else "application/octet-stream"
