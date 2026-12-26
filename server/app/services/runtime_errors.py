from __future__ import annotations

import re


class IncompleteStream(ValueError):
    """Only these fixed messages can be surfaced to the SSE consumer."""

    def __init__(self, reason: str = ""):
        if reason == "length":
            self.code = "ai_length_limit"
            super().__init__("生成已达到长度上限，内容未完成。请缩小范围后重试。")
        else:
            self.code = "ai_stream_incomplete"
            super().__init__("模型未返回完整内容，请重试。")


DRAFT_FAILURE = "本节生成失败，请稍后重试。"
DRAFT_RETRY = "章节连续生成失败，可点击继续重试。"
DRAFT_QUEUE_ERROR = "生成队列状态异常，请点击继续重试。"
DRAFT_FORMAT_ERROR = "无法整理本节标题，请检查大纲后重试。"
DRAFT_LIMIT = "AI 请求受限，请稍后重试。"
_DRAFT_MESSAGES = (
    DRAFT_FAILURE, DRAFT_RETRY, DRAFT_QUEUE_ERROR, DRAFT_FORMAT_ERROR, DRAFT_LIMIT,
    str(IncompleteStream()), str(IncompleteStream("length")),
)


def public_draft_config(config: dict | None) -> dict:
    """Older jobs could contain upstream response bodies. Never echo them."""
    result = dict(config or {})
    job = result.get("generationJob")
    if isinstance(job, dict) and "error" in job and job["error"] not in ("", *_DRAFT_MESSAGES):
        result["generationJob"] = {**job, "error": DRAFT_FAILURE}
    return result


def public_error_message(exc: Exception) -> str:
    raw = str(exc).strip()
    lowered = raw.lower()
    if "not configured" in lowered or "api key" in lowered:
        return "AI 服务还没有配置好，暂时不能生成回复。"
    if "ai_rate_limited" in lowered or "rate limit" in lowered or "too many" in lowered:
        return "模型接口请求太频繁了，系统已经自动重试过。请等十几秒后继续生成这一节。"
    if "timeout" in lowered or "timed out" in lowered:
        return "AI 服务响应有点慢，这次没有完整返回。请稍后重试。"
    if "deepseek api error" in lowered:
        return "模型服务这次没有正常返回，请稍后重试。"
    if "当前笔记不存在或已删除" in raw:
        return raw
    if raw and len(raw) <= 80 and not re.search(r"(traceback|httpx|sqlalchemy|mysql|redis|exception)", lowered):
        return raw
    return "Agent 执行失败，请稍后重试。"
