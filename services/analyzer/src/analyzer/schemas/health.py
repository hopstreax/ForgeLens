from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

INTERNAL_CONTRACT_VERSION: Literal["v1"] = "v1"


class AnalyzerHealthResponse(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    status: Literal["ok", "degraded", "unavailable"]
    service: Literal["analyzer"] = "analyzer"
    contract_version: Literal["v1"] = Field(
        default=INTERNAL_CONTRACT_VERSION,
        alias="contractVersion",
    )
    version: str
    timestamp: datetime
