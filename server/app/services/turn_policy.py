"""One turn's permissions and read-only stream outcome. No I/O."""
from dataclasses import dataclass
from typing import Any

from app.schemas.agent import AgentChatPayload

READ_ONLY_INTENTS = frozenset({"general_chat", "note_search", "note_context_qa"})


@dataclass(frozen=True)
class TurnPermissions:
    blocked_retry: bool
    request_memory: bool


def turn_permissions(payload: AgentChatPayload, intent: str, *, knowledge_scope: bool = False) -> TurnPermissions:
    blocked = payload.retryAnswerOnly and intent not in READ_ONLY_INTENTS
    request = (payload.memoryEnabled and payload.mode != "ask_notes" and not knowledge_scope
               and intent != "planning" and not blocked)
    return TurnPermissions(blocked, request)


def permits_learning(*, memory_enabled: bool, retry: bool, status: str, answer: str) -> bool:
    return memory_enabled and not retry and status == "completed" and bool(answer.strip())


def is_answer_retry(metadata: dict) -> bool:
    # The parent ID is optional on the wire. Older runs only recorded the ID.
    return bool(metadata.get("retryAnswerOnly") or metadata.get("retryOfRunId"))


@dataclass
class AnswerTerminal:
    done: dict[str, Any] | None = None
    error: str = ""
    invalid: bool = False

    def accept(self, kind: str, data: dict) -> bool:
        """Withhold the terminal until persistence and ignore late payloads."""
        if self.done is not None:
            self.invalid = True
            return False
        if kind == "agent_done":
            self.done = data
            return False
        if self.error:
            return False
        if kind == "agent_error":
            self.error = str(data.get("message") or "回答未完成，请重试。")
        return True

    def status(self, answer: str) -> str:
        terminal = (self.done or {}).get("status")
        if terminal == "cancelled":
            return "cancelled"
        if self.error or self.invalid or terminal != "completed" or not answer.strip():
            return "failed"
        return "completed"
