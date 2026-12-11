from dataclasses import dataclass
from typing import Literal, Protocol

from tree_sitter import Node

from analyzer.engine.coordinates import CoordinateError, LineIndex
from analyzer.engine.limits import BudgetExceededReason, ResourceBudget
from analyzer.schemas.indexing import ParseDiagnostic


class AstVisitor(Protocol):
    """Visitor callbacks invoked during iterative AST traversal."""

    def on_enter(self, node: Node, depth: int) -> bool:
        """Called when entering a node. Return False to skip traversing its children."""
        ...

    def on_exit(self, node: Node, depth: int) -> None:
        """Called after a node's subtree has been traversed."""
        ...


@dataclass(frozen=True, slots=True)
class WalkResult:
    status: Literal["COMPLETED", "ABORTED"]
    visited_nodes: int
    max_depth_seen: int
    has_syntax_errors: bool
    diagnostics: list[ParseDiagnostic]
    abort_reason: BudgetExceededReason | None = None


@dataclass(slots=True)
class _WalkFrame:
    node: Node
    depth: int
    entered: bool = False


def walk_tree_iterative(
    root: Node,
    *,
    file_path: str,
    line_index: LineIndex,
    budget: ResourceBudget,
    visitor: AstVisitor | None = None,
) -> WalkResult:
    """Traverse a Tree-sitter CST iteratively in deterministic source order.

    Enforces ResourceBudget.max_ast_nodes, max_ast_depth, and max_diagnostics_per_file
    without using Python recursion. Collects bounded, deduplicated syntax diagnostics
    for ERROR and MISSING nodes while allowing valid sibling subtrees to be visited.
    """
    stack: list[_WalkFrame] = [_WalkFrame(node=root, depth=0)]
    visited_nodes = 0
    max_depth_seen = 0
    has_syntax_errors = root.has_error
    diagnostics: list[ParseDiagnostic] = []
    seen_error_spans: set[tuple[int, int, str]] = set()
    diagnostic_cap_warned = False

    while stack:
        frame = stack[-1]
        node = frame.node

        if not frame.entered:
            if frame.depth > budget.max_ast_depth:
                return WalkResult(
                    status="ABORTED",
                    visited_nodes=visited_nodes,
                    max_depth_seen=max_depth_seen,
                    has_syntax_errors=has_syntax_errors,
                    diagnostics=diagnostics,
                    abort_reason="AST_DEPTH_LIMIT_EXCEEDED",
                )

            visited_nodes += 1
            if visited_nodes > budget.max_ast_nodes:
                return WalkResult(
                    status="ABORTED",
                    visited_nodes=visited_nodes,
                    max_depth_seen=max_depth_seen,
                    has_syntax_errors=has_syntax_errors,
                    diagnostics=diagnostics,
                    abort_reason="AST_NODE_LIMIT_EXCEEDED",
                )

            if frame.depth > max_depth_seen:
                max_depth_seen = frame.depth

            frame.entered = True

            if node.type == "ERROR" or node.is_missing:
                has_syntax_errors = True
                kind_key = "MISSING" if node.is_missing else "ERROR"
                span_key = (node.start_byte, node.end_byte, kind_key)
                if span_key not in seen_error_spans:
                    seen_error_spans.add(span_key)
                    if len(diagnostics) < budget.max_diagnostics_per_file:
                        try:
                            pos = line_index.offset_to_position(node.start_byte)
                            start_line: int | None = pos.line
                            start_column: int | None = pos.column
                        except CoordinateError:
                            start_line = None
                            start_column = None
                        diagnostics.append(
                            ParseDiagnostic(
                                file_path=file_path,
                                severity="ERROR",
                                code="MISSING_TOKEN" if node.is_missing else "SYNTAX_ERROR",
                                message=(
                                    f"Missing syntax token '{node.type}'"
                                    if node.is_missing
                                    else "Syntax error in source tree"
                                ),
                                start_line=start_line,
                                start_column=start_column,
                                source="TREE_SITTER",
                            )
                        )
                    elif not diagnostic_cap_warned:
                        diagnostic_cap_warned = True
                # Skip descending into ERROR node internals to avoid cascading duplicate errors
                if visitor is not None:
                    visitor.on_enter(node, frame.depth)
                    visitor.on_exit(node, frame.depth)
                stack.pop()
                continue

            descend = True
            if visitor is not None:
                descend = visitor.on_enter(node, frame.depth)

            if descend and node.child_count > 0:
                children = node.children
                for idx in range(len(children) - 1, -1, -1):
                    stack.append(_WalkFrame(node=children[idx], depth=frame.depth + 1))
            else:
                if visitor is not None:
                    visitor.on_exit(node, frame.depth)
                stack.pop()
        else:
            if visitor is not None:
                visitor.on_exit(node, frame.depth)
            stack.pop()

    return WalkResult(
        status="COMPLETED",
        visited_nodes=visited_nodes,
        max_depth_seen=max_depth_seen,
        has_syntax_errors=has_syntax_errors,
        diagnostics=diagnostics,
    )
