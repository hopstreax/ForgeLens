from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from analyzer.api.routes.analyze import router as analyze_router
from analyzer.api.routes.health import router as health_router
from analyzer.config import AnalyzerSettings, get_settings
from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.parser_runner import build_version_info
from analyzer.engine.subprocess_host import SubprocessAnalyzerHost, SubprocessHostConfig
from analyzer.logging import configure_logging


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    logger = configure_logging(settings.log_level)
    logger.info("Analyzer service starting")
    yield
    logger.info("Analyzer service shutting down")


def create_app(
    *,
    settings: AnalyzerSettings | None = None,
    host_config: SubprocessHostConfig | None = None,
) -> FastAPI:
    resolved_settings = settings if settings is not None else get_settings()
    resolved_config = (
        host_config
        if host_config is not None
        else SubprocessHostConfig(
            max_concurrency=resolved_settings.max_concurrency,
            max_request_bytes=resolved_settings.max_request_bytes,
            max_files_per_batch=resolved_settings.max_files_per_batch,
            max_file_bytes=resolved_settings.max_file_bytes,
            max_aggregate_source_bytes=resolved_settings.max_aggregate_source_bytes,
            max_stdout_bytes=resolved_settings.max_stdout_bytes,
            max_stderr_bytes=resolved_settings.max_stderr_bytes,
            hard_timeout_ms=resolved_settings.hard_timeout_ms,
            terminate_grace_ms=resolved_settings.terminate_grace_ms,
        )
    )
    app = FastAPI(
        title="ForgeLens Analyzer",
        version=resolved_settings.version,
        lifespan=lifespan,
    )
    app.state.internal_token = resolved_settings.internal_token
    app.state.version_info = build_version_info(
        analyzer_version=resolved_settings.version,
        registry=GrammarRegistry(),
    )
    app.state.analyzer_host = SubprocessAnalyzerHost(resolved_config)
    app.include_router(health_router)
    app.include_router(analyze_router)
    return app


app = create_app()
