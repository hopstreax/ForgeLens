from pydantic_settings import BaseSettings, SettingsConfigDict


class AnalyzerSettings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="ANALYZER_", extra="ignore")

    host: str = "0.0.0.0"
    port: int = 8000
    log_level: str = "INFO"
    version: str = "0.1.0"


def get_settings() -> AnalyzerSettings:
    return AnalyzerSettings()
