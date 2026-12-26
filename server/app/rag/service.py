from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Protocol


@dataclass(frozen=True)
class RagRequest:
    user_id: str
    question: str
    note_id: str | None = None
    fallback_query: str = ""
    selected_text: str = ""
    current_section_id: str | None = None
    unsaved_content: str = ""
    limit_note_excerpts: bool = False


@dataclass(frozen=True)
class RagResult:
    context_mode: str
    context_text: str
    sources: list[dict]
    retrieval_status: Literal["matched", "no_match", "index_pending", "degraded"] | None = None
    retrieval_reasons: tuple[str, ...] = ()

    def status_fields(self) -> dict:
        if not self.retrieval_status:
            return {}
        return {"retrievalStatus": self.retrieval_status, "retrievalReasons": list(self.retrieval_reasons)}


def unavailable_answer(status: str, reasons) -> str:
    if status == "index_pending":
        return "相关笔记的索引还在更新，请稍后重试。"
    if "index_failed" in reasons:
        return "相关笔记的索引异常，请重建索引后重试。"
    if status == "degraded":
        return "本次检索未能完整执行，暂时无法确认是否有相关笔记，请稍后重试。"
    return "我在你的笔记里没有找到相关内容。"


class RagService(Protocol):
    async def retrieve(self, request: RagRequest) -> RagResult: ...


def configured_rag_service() -> RagService:
    """Return NoteFlow's single supported RAG implementation."""
    from app.rag.pipeline.service import LlamaIndexRagService

    return LlamaIndexRagService()
