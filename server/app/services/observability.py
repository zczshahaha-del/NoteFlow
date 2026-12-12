from __future__ import annotations

import logging
import time
import uuid
from collections import defaultdict, deque
import statistics
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from app.observability.context import new_trace_id, structured_log, trace_scope

logger = logging.getLogger("noteflow.http")

_request_counts: dict[str, int] = defaultdict(int)
_status_counts: dict[str, int] = defaultdict(int)
_duration_totals_ms: dict[str, float] = defaultdict(float)
_route_duration_samples_ms: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=2000))
_domain_counts: dict[str, int] = defaultdict(int)
_domain_failures: dict[str, int] = defaultdict(int)
_domain_duration_ms: dict[str, float] = defaultdict(float)
_domain_duration_samples_ms: dict[str, deque[float]] = defaultdict(lambda: deque(maxlen=2000))
_provider_usage: dict[str, dict[str, float | int]] = defaultdict(
    lambda: {
        "calls": 0,
        "cacheHits": 0,
        "failures": 0,
        "inputTokens": 0,
        "outputTokens": 0,
        "estimatedCostUsd": 0.0,
    }
)


def _percentile(values: list[float], ratio: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = max(0, min(len(ordered) - 1, round((len(ordered) - 1) * ratio)))
    return round(ordered[index], 2)


def _latency_summary(samples: deque[float]) -> dict[str, float | int]:
    values = list(samples)
    return {
        "samples": len(values),
        "p50Ms": round(statistics.median(values), 2) if values else 0.0,
        "p95Ms": _percentile(values, 0.95),
    }


def record_metric(domain: str, operation: str, *, status: str = "success", duration_ms: float = 0) -> None:
    key = f"{domain}.{operation}"
    _domain_counts[key] += 1
    _domain_duration_ms[key] += max(0, duration_ms)
    _domain_duration_samples_ms[key].append(max(0, duration_ms))
    if status not in {"success", "ok", "completed"}:
        _domain_failures[key] += 1


def record_provider_usage(
    provider: str,
    operation: str,
    *,
    input_tokens: int = 0,
    output_tokens: int = 0,
    estimated_cost_usd: float = 0.0,
    cache_hit: bool = False,
    failed: bool = False,
) -> None:
    key = f"{provider}.{operation}"
    usage = _provider_usage[key]
    usage["calls"] += 0 if cache_hit else 1
    usage["cacheHits"] += 1 if cache_hit else 0
    usage["failures"] += 1 if failed else 0
    usage["inputTokens"] += max(0, input_tokens)
    usage["outputTokens"] += max(0, output_tokens)
    usage["estimatedCostUsd"] = round(float(usage["estimatedCostUsd"]) + max(0.0, estimated_cost_usd), 8)


def _error_code(status_code: int) -> str:
    return {
        400: "BAD_REQUEST",
        401: "AUTH_REQUIRED",
        403: "FORBIDDEN",
        404: "NOT_FOUND",
        409: "CONFLICT",
        413: "PAYLOAD_TOO_LARGE",
        422: "VALIDATION_ERROR",
        429: "RATE_LIMITED",
        500: "INTERNAL_ERROR",
        502: "UPSTREAM_ERROR",
        503: "SERVICE_UNAVAILABLE",
    }.get(status_code, f"HTTP_{status_code}")


def _error_response(request: Request, status_code: int, message: str, code: str | None = None, *,
                    headers: dict[str, str] | None = None, details: dict[str, str] | None = None) -> JSONResponse:
    request_id = getattr(request.state, "request_id", "")
    trace_id = getattr(request.state, "trace_id", "")
    info = {"code": code or _error_code(status_code), "message": message}
    if details:
        info["details"] = details
    return JSONResponse(
        status_code=status_code,
        headers=headers,
        content={
            "error": info,
            "requestId": request_id,
            "traceId": trace_id,
        },
    )


def metrics_snapshot() -> dict[str, Any]:
    routes = {}
    for route, count in _request_counts.items():
        routes[route] = {
            "requests": count,
            "averageDurationMs": round(_duration_totals_ms[route] / count, 2) if count else 0,
            **_latency_summary(_route_duration_samples_ms[route]),
        }
    import resource
    import sys
    return {
        "peakMiB": round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss /
                         (1024**2 if sys.platform == "darwin" else 1024), 2),
        "routes": routes,
        "statuses": dict(_status_counts),
        "totalRequests": sum(_request_counts.values()),
        "domains": {
            key: {
                "operations": count,
                "failures": _domain_failures[key],
                "averageDurationMs": round(_domain_duration_ms[key] / count, 2) if count else 0,
                **_latency_summary(_domain_duration_samples_ms[key]),
            }
            for key, count in _domain_counts.items()
        },
        "providerUsage": {key: dict(value) for key, value in _provider_usage.items()},
    }


def log_runtime_metrics():
    """Emit only a fixed set of process counters, never raw request paths."""
    from app.database import engine
    from app.rag.pipeline import bm25_cache

    data = metrics_snapshot()
    names = ("api.request", "database.acquire", "bm25.build", "retrieval.title",
             "retrieval.bm25", "retrieval.vector", "retrieval.literal", "timeout.bm25",
             "timeout.vector", "timeout.literal", "agent.first_token", "provider.chat",
             "provider.completion", "provider.embedding", "outbox.dispatch")
    domains = {key.replace("first_token", "first_response"): data["domains"][key]
               for key in names if key in data["domains"]}
    routes = {name: data["routes"][name] for name in ("GET /api/health", "GET /api/notes", "GET /health", "GET /notes")
              if name in data["routes"]}
    structured_log(logger, logging.INFO, "runtime_metrics", domains=domains, routes=routes,
                   peakMiB=data["peakMiB"], checkedOut=engine.pool.checkedout(),
                   bm25Building=len(bm25_cache.building), bm25Cached=len(bm25_cache.cache))


async def report_runtime_metrics():
    import asyncio
    while True:
        await asyncio.sleep(60)
        try:
            log_runtime_metrics()
        except Exception:
            logger.exception("Cannot report runtime metrics")


def install_observability(app: FastAPI) -> None:
    @app.middleware("http")
    async def observe_request(request: Request, call_next):
        supplied = request.headers.get("x-request-id", "")
        request_id = supplied[:80] if supplied and supplied.replace("-", "").isalnum() else uuid.uuid4().hex
        supplied_trace = request.headers.get("x-trace-id", "")
        trace_id = supplied_trace[:80] if supplied_trace and supplied_trace.replace("-", "").isalnum() else new_trace_id()
        request.state.request_id = request_id
        request.state.trace_id = trace_id
        started = time.perf_counter()
        with trace_scope(request_id=request_id, trace_id=trace_id):
            try:
                response = await call_next(request)
            except Exception:
                duration_ms = (time.perf_counter() - started) * 1000
                record_metric("api", "request", status="failed", duration_ms=duration_ms)
                structured_log(logger, logging.ERROR, "http_request_failed", method=request.method, path=request.url.path, durationMs=round(duration_ms, 2))
                raise

        duration_ms = (time.perf_counter() - started) * 1000
        route = getattr(request.scope.get("route"), "path", "unmatched")
        route_key = f"{request.method} {route}"
        _request_counts[route_key] += 1
        _status_counts[str(response.status_code)] += 1
        _duration_totals_ms[route_key] += duration_ms
        _route_duration_samples_ms[route_key].append(duration_ms)
        record_metric("api", "request", status="success" if response.status_code < 500 else "failed", duration_ms=duration_ms)
        response.headers["X-Request-Id"] = request_id
        response.headers["X-Trace-Id"] = trace_id
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(), geolocation=(), payment=()"
        response.headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
        response.headers["Cross-Origin-Resource-Policy"] = "same-site"
        with trace_scope(request_id=request_id, trace_id=trace_id):
            structured_log(logger, logging.INFO, "http_request", method=request.method, route=route, status=response.status_code, durationMs=round(duration_ms, 2))
        return response

    @app.exception_handler(HTTPException)
    async def handle_http_exception(request: Request, error: HTTPException):
        details = None
        headers = {}
        if isinstance(error.detail, dict):
            message = str(error.detail.get("message") or error.detail.get("detail") or "request failed")
            code = str(error.detail.get("code") or _error_code(error.status_code))
            if error.status_code == 409 and code == "NOTE_VERSION_CONFLICT":
                details = {key: value for key in ("currentUpdatedAt", "currentContentHash")
                           if isinstance(value := error.detail.get(key), str) and len(value) <= 64}
        else:
            message = str(error.detail)
            code = _error_code(error.status_code)
        if error.status_code == 429:
            for name, value in (error.headers or {}).items():
                if name.lower() == "retry-after" and value.isascii() and value.isdecimal() and len(value) <= 8:
                    headers["Retry-After"] = value
        return _error_response(request, error.status_code, message, code, headers=headers, details=details)

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(request: Request, error: RequestValidationError):
        fields = [".".join(str(part) for part in item.get("loc", [])[1:]) for item in error.errors()]
        suffix = f": {', '.join(item for item in fields if item)}" if fields else ""
        return _error_response(request, 422, f"请求参数有误{suffix}", "VALIDATION_ERROR")

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, error: Exception):
        logger.exception("unhandled request error", exc_info=error)
        return _error_response(request, 500, "服务器暂时无法完成请求", "INTERNAL_ERROR")


async def architecture_snapshot(*, processes=1, reserve=10):
    """Internal aggregate diagnostics only. No prompts, account keys or filenames."""
    from sqlalchemy import text
    from app.config import cfg
    from app.database import AsyncSessionLocal, engine
    from app.services.note_indexing import profile
    from app.rag.pipeline import bm25_cache
    async with AsyncSessionLocal() as s:
        stats = dict((await s.execute(text("""
            SELECT current_setting('max_connections')::int AS capacity,
                current_setting('superuser_reserved_connections')::int AS reserved,
                (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend') AS clients,
                (SELECT count(*) FROM integration_outbox WHERE status='dead') AS dead,
                (SELECT count(*) FROM integration_outbox
                 WHERE (status IN ('pending','memory_pending','attachment_pending') AND attempts>=max_attempts)
                    OR (status IN ('processing','memory_processing','attachment_processing')
                        AND coalesce(heartbeat_at,locked_at) IS NULL)) AS anomalous,
                (SELECT count(*) FROM memory_write_attempts WHERE status='cleanup_pending') AS compensation,
                (SELECT count(*) FROM note_index_jobs WHERE status='failed') AS failed_indexes,
                (SELECT count(*) FROM notes n LEFT JOIN rag_v2_index_states r ON n.id=r.note_id
                  WHERE n.deleted_at IS NULL AND (n.section_revision IS DISTINCT FROM n.search_revision
                     OR n.section_profile IS DISTINCT FROM :sections OR r.published_revision IS DISTINCT FROM n.search_revision
                     OR r.published_profile IS DISTINCT FROM :rag OR r.status IS DISTINCT FROM 'indexed')) AS outdated,
                coalesce(extract(epoch FROM (now() AT TIME ZONE 'UTC' - least(
                    (SELECT min(available_at) FROM integration_outbox
                      WHERE status IN ('pending','memory_pending','attachment_pending')),
                    (SELECT min(created_at) FROM note_index_jobs WHERE status='pending')
                )))::int,0) AS oldest_seconds
        """), {"sections": profile(False), "rag": profile(True)})).mappings().one())
    stats["oldest_seconds"] = max(0, stats["oldest_seconds"])
    stats["max_pool_connections"] = (cfg.DB_POOL_SIZE + cfg.DB_MAX_OVERFLOW) * processes
    stats["headroom"] = (stats["capacity"] - stats["reserved"] - reserve - stats["clients"]
                         - stats["max_pool_connections"])
    stats["checked_out"] = engine.pool.checkedout()
    stats["bm25_building"] = len(bm25_cache.building)
    stats["bm25_cached"] = len(bm25_cache.cache)
    stats["alerts"] = [k for k in ("dead", "anomalous", "compensation") if stats[k]]
    if stats["oldest_seconds"] > 600:
        stats["alerts"].append("delayed")
    if stats["headroom"] < 0:
        stats["alerts"].append("capacity")
    return stats
