import hmac
import json

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from analyzer.engine.subprocess_host import AnalyzerExecutionError, SubprocessAnalyzerHost
from analyzer.schemas.indexing import (
    AnalyzerVersionInfo,
    AnalyzeSymbolsRequest,
    AnalyzeSymbolsResponse,
)

router = APIRouter(prefix="/internal/v1", tags=["internal-analysis"])


def get_analyzer_host(request: Request) -> SubprocessAnalyzerHost:
    host: SubprocessAnalyzerHost = request.app.state.analyzer_host
    return host


def _check_internal_auth(request: Request) -> JSONResponse | None:
    expected: str | None = request.app.state.internal_token
    if expected is None:
        return None
    provided = request.headers.get("x-internal-service-token")
    if provided is None or not hmac.compare_digest(
        provided.encode("utf-8"), expected.encode("utf-8")
    ):
        return JSONResponse(
            status_code=401,
            content={
                "error": {
                    "code": "UNAUTHORIZED",
                    "message": "Invalid or missing internal service token",
                }
            },
        )
    return None


async def _read_bounded_http_body(request: Request, *, max_bytes: int) -> bytes:
    content_length_raw = request.headers.get("content-length")
    if content_length_raw is not None:
        try:
            if int(content_length_raw) > max_bytes:
                raise AnalyzerExecutionError(
                    "ANALYZER_REQUEST_TOO_LARGE",
                    f"HTTP Content-Length {content_length_raw} exceeds limit {max_bytes}",
                    http_status=413,
                )
        except ValueError:
            pass

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            raise AnalyzerExecutionError(
                "ANALYZER_REQUEST_TOO_LARGE",
                f"HTTP request body exceeds limit {max_bytes} bytes",
                http_status=413,
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.get(
    "/version",
    response_model=AnalyzerVersionInfo,
    response_model_by_alias=True,
)
async def get_version(request: Request) -> AnalyzerVersionInfo | JSONResponse:
    auth_error = _check_internal_auth(request)
    if auth_error is not None:
        return auth_error
    version_info: AnalyzerVersionInfo = request.app.state.version_info
    return version_info


@router.post(
    "/analyze/symbols",
    response_model=AnalyzeSymbolsResponse,
    response_model_by_alias=True,
)
async def analyze_symbols(request: Request) -> AnalyzeSymbolsResponse | JSONResponse:
    auth_error = _check_internal_auth(request)
    if auth_error is not None:
        return auth_error

    host = get_analyzer_host(request)
    try:
        raw_body = await _read_bounded_http_body(
            request,
            max_bytes=host.config.max_request_bytes,
        )
    except AnalyzerExecutionError as exc:
        return JSONResponse(
            status_code=exc.http_status,
            content={"error": {"code": exc.code, "message": exc.message}},
        )

    try:
        payload = AnalyzeSymbolsRequest.model_validate_json(raw_body)
    except ValidationError as exc:
        return JSONResponse(
            status_code=422,
            content={"detail": json.loads(exc.json())},
        )

    try:
        return await host.analyze(payload)
    except AnalyzerExecutionError as exc:
        return JSONResponse(
            status_code=exc.http_status,
            content={
                "error": {
                    "code": exc.code,
                    "message": exc.message,
                }
            },
        )
