from tree_sitter import Node

from analyzer.engine.ast_walker import walk_tree_iterative
from analyzer.engine.coordinates import LineIndex
from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.limits import ResourceBudget


class _RecordingVisitor:
    def __init__(self) -> None:
        self.events: list[tuple[str, str, int]] = []

    def on_enter(self, node: Node, depth: int) -> bool:
        self.events.append(("enter", node.type, depth))
        return True

    def on_exit(self, node: Node, depth: int) -> None:
        self.events.append(("exit", node.type, depth))


def test_iterative_walker_visits_nodes_in_deterministic_source_order() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    source = b"const a = 1; const b = 2;"
    tree = parser.parse(source)
    visitor = _RecordingVisitor()

    result = walk_tree_iterative(
        tree.root_node,
        file_path="src/order.ts",
        line_index=LineIndex.from_bytes(source),
        budget=ResourceBudget(),
        visitor=visitor,
    )

    assert result.status == "COMPLETED"
    assert result.visited_nodes > 0
    assert result.has_syntax_errors is False
    assert visitor.events[0] == ("enter", "program", 0)
    assert visitor.events[-1] == ("exit", "program", 0)


def test_iterative_walker_enforces_max_ast_nodes_and_depth_limits() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    source = b"export function f() { if (true) { const x = 1; } }"
    tree = parser.parse(source)
    idx = LineIndex.from_bytes(source)

    node_limited = walk_tree_iterative(
        tree.root_node,
        file_path="src/lim.ts",
        line_index=idx,
        budget=ResourceBudget(max_ast_nodes=3),
    )
    assert node_limited.status == "ABORTED"
    assert node_limited.abort_reason == "AST_NODE_LIMIT_EXCEEDED"

    depth_limited = walk_tree_iterative(
        tree.root_node,
        file_path="src/lim.ts",
        line_index=idx,
        budget=ResourceBudget(max_ast_depth=2),
    )
    assert depth_limited.status == "ABORTED"
    assert depth_limited.abort_reason == "AST_DEPTH_LIMIT_EXCEEDED"


def test_iterative_walker_caps_syntax_diagnostics() -> None:
    registry = GrammarRegistry()
    parser = registry.create_parser("typescript")
    source = b"const = ;\nconst = ;\nconst = ;\n"
    tree = parser.parse(source)

    result = walk_tree_iterative(
        tree.root_node,
        file_path="src/bad.ts",
        line_index=LineIndex.from_bytes(source),
        budget=ResourceBudget(max_diagnostics_per_file=2),
    )
    assert result.status == "COMPLETED"
    assert result.has_syntax_errors is True
    assert len(result.diagnostics) == 2
