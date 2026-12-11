from typing import Literal

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class AnalyzerSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="ANALYZER_", extra="ignore")

    env: Literal["development", "test", "production"] = "development"
    host: str = "0.0.0.0"
    port: int = 8000
    log_level: str = "INFO"
    version: str = "0.1.0"
    internal_token: str | None = None
    max_concurrency: int = 1
    max_request_bytes: int = 10_485_760
    max_files_per_batch: int = 500
    max_file_bytes: int = 1_048_576
    max_aggregate_source_bytes: int = 8_388_608
    max_stdout_bytes: int = 16_777_216
    max_stderr_bytes: int = 65_536
    hard_timeout_ms: int = 35_000
    terminate_grace_ms: int = 1_000

    @model_validator(mode="after")
    def validate_internal_token_policy(self) -> "AnalyzerSettings":
        token = self.internal_token.strip() if self.internal_token is not None else None
        normalized = token if token else None
        if self.env == "production" and (normalized is None or len(normalized) < 32):
            raise ValueError("ANALYZER_INTERNAL_TOKEN must be at least 32 characters in production")
        self.internal_token = normalized
        return self


def get_settings() -> AnalyzerSettings:
    return AnalyzerSettings()
