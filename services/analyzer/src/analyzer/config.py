from pydantic_settings import BaseSettings, SettingsConfigDict


class AnalyzerSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="ANALYZER_", extra="ignore")

    host: str = "0.0.0.0"
    port: int = 8000
    log_level: str = "INFO"
    version: str = "0.1.0"
    max_concurrency: int = 1
    max_request_bytes: int = 10_485_760
    max_files_per_batch: int = 500
    max_file_bytes: int = 1_048_576
    max_aggregate_source_bytes: int = 8_388_608
    max_stdout_bytes: int = 16_777_216
    max_stderr_bytes: int = 65_536
    hard_timeout_ms: int = 35_000
    terminate_grace_ms: int = 1_000


def get_settings() -> AnalyzerSettings:
    return AnalyzerSettings()
