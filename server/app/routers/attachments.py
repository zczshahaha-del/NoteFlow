from __future__ import annotations

from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Response
from app.config import cfg
from app.deps import CurrentUser, get_current_user
from app.models.db import NoteAttachment
from app.services.attachment_policy import UnsupportedAttachment, safe_filename, validated_content_type
from app.services.attachment_service import AttachmentService

router = APIRouter(tags=["attachments"])


def _dt(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value else None


def _attachment_out(item: NoteAttachment) -> dict:
    return {
        "id": item.id,
        "noteId": item.note_id,
        "fileName": item.file_name,
        "contentType": item.content_type,
        "size": item.size,
        "sha256": item.sha256,
        "downloadUrl": f"/api/attachments/{item.id}/content",
        "createdAt": _dt(item.created_at),
    }


def attachment_response(item: NoteAttachment, content: bytes) -> Response:
    # Historical uploads may contain active formats; only verified raster images
    # are inline. Everything else is downloaded with a sandbox and no MIME sniff.
    try:
        kind = validated_content_type(item.file_name, item.content_type, content)
    except UnsupportedAttachment:
        kind = "application/octet-stream"
    disposition = "inline" if kind.startswith("image/") else "attachment"
    return Response(content=content, media_type=kind, headers={
        "Content-Disposition": f'{disposition}; filename="{item.file_name.encode("ascii", "ignore").decode() or "attachment"}"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


@router.post("/attachments")
async def upload_attachment(
    content: bytes = Body(..., media_type="application/octet-stream"),
    x_file_name: str = Header("attachment", alias="X-File-Name"),
    x_note_id: Optional[str] = Header(None, alias="X-Note-Id"),
    x_content_type: Optional[str] = Header(None, alias="X-Content-Type"),
    user: CurrentUser = Depends(get_current_user),
):
    if not content:
        raise HTTPException(status_code=400, detail="attachment is empty")
    if len(content) > cfg.ATTACHMENT_MAX_BYTES:
        raise HTTPException(status_code=413, detail="attachment exceeds size limit")

    file_name = safe_filename(x_file_name)
    try:
        content_type = validated_content_type(file_name, x_content_type, content)
    except UnsupportedAttachment as exc:
        raise HTTPException(415, detail=str(exc)) from None

    try:
        item = await AttachmentService().create(
            user_id=user.id,
            note_id=x_note_id,
            file_name=file_name,
            content_type=content_type,
            content=content,
        )
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return {"attachment": _attachment_out(item)}


@router.get("/notes/{note_id}/attachments")
async def list_note_attachments(note_id: str, user: CurrentUser = Depends(get_current_user)):
    items = await AttachmentService().list_for_note(user.id, note_id)
    return {"attachments": [_attachment_out(item) for item in items]}


@router.get("/attachments/{attachment_id}")
async def download_attachment(attachment_id: str, user: CurrentUser = Depends(get_current_user)):
    try:
        item, content = await AttachmentService().read(user.id, attachment_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except FileNotFoundError as error:
        raise HTTPException(status_code=410, detail="attachment content is missing") from error
    return attachment_response(item, content)


@router.get("/attachments/{attachment_id}/content")
async def read_attachment_content(attachment_id: str, user: CurrentUser = Depends(get_current_user)):
    # Old saved URLs may still carry sig=. The session is always authoritative;
    # possession of a historical URL grants no access and logout revokes access.
    return await download_attachment(attachment_id, user)


@router.delete("/attachments/{attachment_id}")
async def delete_attachment(attachment_id: str, user: CurrentUser = Depends(get_current_user)):
    try:
        await AttachmentService().delete(user.id, attachment_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return {"ok": True}
