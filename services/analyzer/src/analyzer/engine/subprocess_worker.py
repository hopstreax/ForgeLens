import sys

from pydantic import ValidationError

from analyzer.engine.parser_runner import run_analysis_batch
from analyzer.schemas.indexing import AnalyzeSymbolsRequest

DEFAULT_MAX_STDIN_BYTES = 16_777_216


def main() -> int:
    """Isolated child entrypoint: reads bounded JSON from stdin, writes JSON response to stdout."""
    raw = sys.stdin.buffer.read(DEFAULT_MAX_STDIN_BYTES + 1)
    if len(raw) > DEFAULT_MAX_STDIN_BYTES:
        sys.stderr.write("Request exceeds maximum stdin byte limit\n")
        return 2

    try:
        request = AnalyzeSymbolsRequest.model_validate_json(raw)
    except ValidationError as exc:
        sys.stderr.write(f"Invalid analysis request: {exc}\n")
        return 2

    response = run_analysis_batch(request)
    sys.stdout.buffer.write(response.model_dump_json(by_alias=True).encode("utf-8"))
    sys.stdout.buffer.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
