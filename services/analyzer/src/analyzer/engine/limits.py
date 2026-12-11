import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

from tree_sitter import Parser, Point, Tree

BudgetExceededReason = Literal[
    "FILE_TOO_LARGE",
    "AST_NODE_LIMIT_EXCEEDED",
    "AST_DEPTH_LIMIT_EXCEEDED",
    "PARSE_DEADLINE_EXCEEDED",
    "BATCH_DEADLINE_EXCEEDED",
    "DIAGNOSTIC_LIMIT_EXCEEDED",
]


@dataclass(frozen=True, slots=True)
class ResourceBudget:
    """Deterministic resource limits for Tree-sitter parsing and traversal.

    Note: Python-level budgets and cooperative progress callbacks do NOT replace
    OS-level memory limits or subprocess kill watchdogs (implemented in 2.1B-3).
    """

    max_file_bytes: int = 1_048_576
    max_ast_nodes: int = 500_000
    max_ast_depth: int = 512
    per_file_parse_timeout_ms: int = 5_000
    batch_timeout_ms: int = 30_000
    max_diagnostics_per_file: int = 100

    def __post_init__(self) -> None:
        for field_name in (
            "max_file_bytes",
            "max_ast_nodes",
            "max_ast_depth",
            "per_file_parse_timeout_ms",
            "batch_timeout_ms",
            "max_diagnostics_per_file",
        ):
            value = getattr(self, field_name)
            if value <= 0:
                raise ValueError(f"{field_name} must be a positive integer, got {value}")

    def check_file_size(self, byte_length: int) -> BudgetExceededReason | None:
        if byte_length > self.max_file_bytes:
            return "FILE_TOO_LARGE"
        return None


class CooperativeDeadline:
    """Monotonic-clock cooperative deadline tracker for per-file and batch limits."""

    def __init__(
        self,
        *,
        per_file_timeout_ms: int,
        batch_deadline_s: float | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if per_file_timeout_ms <= 0:
            raise ValueError("per_file_timeout_ms must be positive")
        self._clock = clock
        self._started_s = clock()
        self._file_deadline_s = self._started_s + (per_file_timeout_ms / 1000.0)
        self._batch_deadline_s = batch_deadline_s

    def expired_reason(
        self,
    ) -> Literal["PARSE_DEADLINE_EXCEEDED", "BATCH_DEADLINE_EXCEEDED"] | None:
        now = self._clock()
        if self._batch_deadline_s is not None and now >= self._batch_deadline_s:
            return "BATCH_DEADLINE_EXCEEDED"
        if now >= self._file_deadline_s:
            return "PARSE_DEADLINE_EXCEEDED"
        return None

    def is_expired(self) -> bool:
        return self.expired_reason() is not None

    def elapsed_ms(self) -> int:
        return max(0, int((self._clock() - self._started_s) * 1000))


@dataclass(frozen=True, slots=True)
class ParseOutcome:
    """Explicit parse outcome distinguishing completed trees from aborted parses."""

    status: Literal["COMPLETED", "ABORTED"]
    tree: Tree | None
    abort_reason: BudgetExceededReason | None
    elapsed_ms: int


def make_chunked_reader(
    source_bytes: bytes,
    *,
    chunk_size: int = 4096,
) -> Callable[[int, Point], bytes]:
    """Create a Tree-sitter read callback over source_bytes.

    tree-sitter>=0.24 ignores progress_callback when passed a raw bytes buffer, so
    cooperative cancellation requires a chunked read callback.
    """
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    total_len = len(source_bytes)

    def read_chunk(byte_offset: int, _point: Point) -> bytes:
        if byte_offset >= total_len:
            return b""
        return source_bytes[byte_offset : byte_offset + chunk_size]

    return read_chunk


def parse_with_budget(
    parser: Parser,
    source_bytes: bytes,
    *,
    budget: ResourceBudget,
    deadline: CooperativeDeadline,
    chunk_size: int = 4096,
) -> ParseOutcome:
    """Parse source_bytes with cooperative deadline and file-size enforcement.

    Never converts an aborted or timed-out parse into a successful empty tree.
    """
    size_error = budget.check_file_size(len(source_bytes))
    if size_error is not None:
        return ParseOutcome(
            status="ABORTED",
            tree=None,
            abort_reason=size_error,
            elapsed_ms=deadline.elapsed_ms(),
        )

    pre_expired = deadline.expired_reason()
    if pre_expired is not None:
        return ParseOutcome(
            status="ABORTED",
            tree=None,
            abort_reason=pre_expired,
            elapsed_ms=deadline.elapsed_ms(),
        )

    cancel_reason: Literal["PARSE_DEADLINE_EXCEEDED", "BATCH_DEADLINE_EXCEEDED"] | None = None

    def on_progress(_byte_offset: int, _has_error: bool) -> bool:
        nonlocal cancel_reason
        reason = deadline.expired_reason()
        if reason is not None:
            cancel_reason = reason
            return True
        return False

    reader = make_chunked_reader(source_bytes, chunk_size=chunk_size)
    try:
        tree = parser.parse(reader, progress_callback=on_progress)
    except ValueError:
        return ParseOutcome(
            status="ABORTED",
            tree=None,
            abort_reason=cancel_reason or "PARSE_DEADLINE_EXCEEDED",
            elapsed_ms=deadline.elapsed_ms(),
        )

    return ParseOutcome(
        status="COMPLETED",
        tree=tree,
        abort_reason=None,
        elapsed_ms=deadline.elapsed_ms(),
    )
