from __future__ import annotations

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import ValidationError

from app.deps import CurrentUser, get_current_user
from app.services.attachment_policy import UnsupportedAttachment
from app.services import backup_volumes as volumes_service
from app.services.knowledge_backup import KnowledgeBackup, MAX_BACKUP_BYTES, export_knowledge, import_knowledge

router = APIRouter(tags=["knowledge"])
PRIVATE = {"Cache-Control": "private, no-store"}


@router.get("/knowledge-backup/markdown")
async def download_markdown(noteId: str | None = None, user: CurrentUser = Depends(get_current_user)):
    try:
        backup = await export_knowledge(user.id, markdown=True, note_id=noteId)
    except ValueError:
        raise HTTPException(409, "正文导出失败，请检查笔记或缩小范围。") from None
    return Response(backup.model_dump_json(include={"notes", "categories"}), media_type="application/json", headers=PRIVATE)


@router.get("/knowledge-backup")
async def download_backup(user: CurrentUser = Depends(get_current_user), volumes: bool = False):
    try:
        backup = await export_knowledge(user.id, volumes=volumes)
        if volumes:
            return Response(volumes_service.pack(backup), media_type="application/octet-stream", headers=PRIVATE)
    except (FileNotFoundError, ValidationError):
        raise HTTPException(409, "备份资料缺失或无效，未生成不完整备份。") from None
    except ValueError as exc:
        raise HTTPException(409, detail="备份未完成，" + str(exc)) from None
    return Response(backup.model_dump_json(), media_type="application/json", headers=PRIVATE)


@router.post("/knowledge-backup/import")
async def restore_backup(request: Request, x_import_id: str = Header(..., pattern=r"^[A-Za-z0-9_-]{1,64}$"),
                         user: CurrentUser = Depends(get_current_user), part: int | None = None, commit: bool = False):
    if part is not None and commit:
        raise HTTPException(400, "不能同时上传与提交")
    limit = MAX_BACKUP_BYTES if part is None else volumes_service.PART_BYTES + volumes_service.MAX_HEADER + 1
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > limit:
            raise HTTPException(413, "导入请求超过大小限制")
        raw.extend(chunk)
    try:
        if part is not None:
            return {"received": volumes_service.accept(user.id, x_import_id, part, raw)}
        backup = (volumes_service.assemble(user.id, x_import_id, raw) if commit
                  else KnowledgeBackup.model_validate_json(raw))
        result = await import_knowledge(user.id, backup, x_import_id)
    except UnsupportedAttachment as exc:
        raise HTTPException(415, detail=str(exc)) from None
    except ValidationError:
        raise HTTPException(422, detail="备份格式或引用关系不正确") from None
    except ValueError as exc:
        raise HTTPException(422, detail=str(exc)) from None
    return {"ok": True, **result}
