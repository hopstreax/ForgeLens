from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from analyzer.main import create_app
from analyzer.schemas.health import AnalyzerHealthResponse

FIXTURES_DIR = (
    Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "health"
)


def test_internal_health_returns_ok() -> None:
    app = create_app()
    with TestClient(app) as client:
        response = client.get("/internal/v1/health")

    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert data["service"] == "analyzer"
    assert data["contractVersion"] == "v1"
    assert "version" in data
    assert "timestamp" in data


def test_shared_analyzer_health_fixtures_with_pydantic() -> None:
    valid_json = (FIXTURES_DIR / "analyzer-health.valid.json").read_text(encoding="utf-8")
    parsed = AnalyzerHealthResponse.model_validate_json(valid_json)
    assert parsed.status == "ok"
    assert parsed.service == "analyzer"
    assert parsed.contract_version == "v1"

    invalid_json = (FIXTURES_DIR / "analyzer-health.invalid.json").read_text(encoding="utf-8")
    with pytest.raises(ValidationError):
        AnalyzerHealthResponse.model_validate_json(invalid_json)
