from datetime import UTC, datetime

from fastapi import APIRouter

from analyzer.config import get_settings
from analyzer.schemas.health import AnalyzerHealthResponse

router = APIRouter(prefix="/internal/v1", tags=["internal-health"])


@router.get("/health", response_model=AnalyzerHealthResponse, response_model_by_alias=True)
def get_health() -> AnalyzerHealthResponse:
    settings = get_settings()
    return AnalyzerHealthResponse(
        status="ok",
        service="analyzer",
        version=settings.version,
        timestamp=datetime.now(UTC),
    )
