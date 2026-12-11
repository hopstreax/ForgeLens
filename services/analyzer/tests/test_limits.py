import pytest

from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.limits import CooperativeDeadline, ResourceBudget, parse_with_budget


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance_ms(self, ms: float) -> None:
        self.now += ms / 1000.0


def test_resource_budget_validation_and_file_size_check() -> None:
    budget = ResourceBudget(max_file_bytes=64)
    assert budget.check_file_size(64) is None
    assert budget.check_file_size(65) == "FILE_TOO_LARGE"

    with pytest.raises(ValueError, match="positive integer"):
        ResourceBudget(max_file_bytes=0)
    with pytest.raises(ValueError, match="positive integer"):
        ResourceBudget(max_ast_depth=-1)


def test_parse_with_budget_rejects_oversized_file_explicitly() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    budget = ResourceBudget(max_file_bytes=16)
    deadline = CooperativeDeadline(per_file_timeout_ms=1000, clock=FakeClock())

    outcome = parse_with_budget(
        parser, b"const x: number = 123456;", budget=budget, deadline=deadline
    )
    assert outcome.status == "ABORTED"
    assert outcome.tree is None
    assert outcome.abort_reason == "FILE_TOO_LARGE"


def test_parse_with_budget_cancels_on_cooperative_deadline_without_returning_empty_tree() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    budget = ResourceBudget(per_file_parse_timeout_ms=50)

    ticks = 0

    def advancing_clock() -> float:
        nonlocal ticks
        ticks += 1
        # First call sets start_s=100.0; subsequent ticks after pre-check cross +60ms
        return 100.0 if ticks <= 2 else 100.06

    deadline = CooperativeDeadline(per_file_timeout_ms=50, clock=advancing_clock)

    # Large enough source with small chunk_size so progress_callback fires
    source = b"export const item = 1;\n" * 200

    outcome = parse_with_budget(parser, source, budget=budget, deadline=deadline, chunk_size=64)
    assert outcome.status == "ABORTED"
    assert outcome.tree is None
    assert outcome.abort_reason == "PARSE_DEADLINE_EXCEEDED"


def test_batch_deadline_takes_precedence_and_completed_parse_returns_tree() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    clock = FakeClock(start=100.0)
    budget = ResourceBudget(per_file_parse_timeout_ms=5000, batch_timeout_ms=100)
    deadline = CooperativeDeadline(
        per_file_timeout_ms=5000,
        batch_deadline_s=100.1,
        clock=clock,
    )

    ok = parse_with_budget(parser, b"const a: number = 1;", budget=budget, deadline=deadline)
    assert ok.status == "COMPLETED"
    assert ok.tree is not None
    assert ok.abort_reason is None

    clock.advance_ms(150)
    expired = parse_with_budget(parser, b"const a: number = 1;", budget=budget, deadline=deadline)
    assert expired.status == "ABORTED"
    assert expired.tree is None
    assert expired.abort_reason == "BATCH_DEADLINE_EXCEEDED"
