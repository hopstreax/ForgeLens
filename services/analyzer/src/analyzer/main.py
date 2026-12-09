from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from analyzer.api.routes.health import router as health_router
from analyzer.config import get_settings
from analyzer.logging import configure_logging


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    logger = configure_logging(settings.log_level)
    logger.info("Analyzer service starting")
    yield
    logger.info("Analyzer service shutting down")


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="ForgeLens Analyzer",
        version=settings.version,
        lifespan=lifespan,
    )
    app.include_router(health_router)
    return app


app = create_app()
