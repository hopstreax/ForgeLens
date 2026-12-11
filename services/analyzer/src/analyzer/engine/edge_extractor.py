from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from tree_sitter import Node

from analyzer.engine.ast_walker import walk_tree_iterative
from analyzer.engine.coordinates import LineIndex
from analyzer.engine.limits import BudgetExceededReason, ResourceBudget
from analyzer.schemas.indexing import (
    ExtractedModuleEdge,
    ModuleEdgeKind,
    ModuleResolutionStatus,
    ParseDiagnostic,
    SemVerStr,
)


@dataclass(frozen=True, slots=True)
class EdgeExtractionResult:
    status: Literal["COMPLETED", "ABORTED"]
    edges: list[ExtractedModuleEdge]
    diagnostics: list[ParseDiagnostic]
    has_syntax_errors: bool
    abort_reason: BudgetExceededReason | None = None


def _decode_node_text(node: Node) -> str:
    if node.text is None:
        return ""
    return node.text.decode("utf-8", errors="replace")


def _extract_string_literal(node: Node | None) -> str | None:
    if node is None:
        return None
    if node.type == "string":
        fragments = [
            _decode_node_text(child) for child in node.children if child.type == "string_fragment"
        ]
        if fragments:
            return "".join(fragments)
        raw = _decode_node_text(node)
        if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ("'", '"'):
            return raw[1:-1]
        return raw if raw else None
    if node.type == "template_string":
        if any(child.type == "template_substitution" for child in node.children):
            return None
        raw = _decode_node_text(node)
        if len(raw) >= 2 and raw.startswith("`") and raw.endswith("`"):
            return raw[1:-1]
    return None


def _find_child_by_type(node: Node, node_type: str) -> Node | None:
    for child in node.children:
        if child.type == node_type:
            return child
    return None


class _EdgeVisitor:
    def __init__(
        self,
        *,
        revision_id: UUID,
        file_path: str,
        analyzer_version: SemVerStr,
        line_index: LineIndex,
    ) -> None:
        self._revision_id = revision_id
        self._file_path = file_path
        self._analyzer_version = analyzer_version
        self._line_index = line_index
        self.edges: list[ExtractedModuleEdge] = []

    def _emit_edge(
        self,
        *,
        node: Node,
        edge_kind: ModuleEdgeKind,
        raw_specifier: str | None,
        imported_names: list[str],
        resolution_status: ModuleResolutionStatus,
    ) -> None:
        span = self._line_index.span_from_bytes(node.start_byte, node.end_byte)
        self.edges.append(
            ExtractedModuleEdge(
                revision_id=self._revision_id,
                edge_kind=edge_kind,
                source_path=self._file_path,
                raw_specifier=raw_specifier,
                imported_names=imported_names,
                resolution_status=resolution_status,
                resolved_target_path=None,
                start_line=span.start_line,
                start_column=span.start_column,
                end_line=span.end_line,
                end_column=span.end_column,
                syntax_source="TREE_SITTER",
                semantic_source=None,
                analyzer_version=self._analyzer_version,
            )
        )

    def _handle_import_statement(self, node: Node) -> None:
        source_node = node.child_by_field_name("source")
        specifier = _extract_string_literal(source_node)
        if specifier is None:
            return

        clause = _find_child_by_type(node, "import_clause")
        if clause is None:
            self._emit_edge(
                node=node,
                edge_kind="STATIC_IMPORT",
                raw_specifier=specifier,
                imported_names=[],
                resolution_status="UNRESOLVED",
            )
            return

        emitted = False
        default_ident = _find_child_by_type(clause, "identifier")
        if default_ident is not None:
            name = _decode_node_text(default_ident).strip()
            if name:
                self._emit_edge(
                    node=node,
                    edge_kind="DEFAULT_IMPORT",
                    raw_specifier=specifier,
                    imported_names=[name],
                    resolution_status="UNRESOLVED",
                )
                emitted = True

        ns_import = _find_child_by_type(clause, "namespace_import")
        if ns_import is not None:
            self._emit_edge(
                node=node,
                edge_kind="NAMESPACE_IMPORT",
                raw_specifier=specifier,
                imported_names=["*"],
                resolution_status="UNRESOLVED",
            )
            emitted = True

        named_imports = _find_child_by_type(clause, "named_imports")
        if named_imports is not None:
            names: list[str] = []
            for spec in named_imports.children:
                if spec.type == "import_specifier":
                    orig = spec.child_by_field_name("name")
                    if orig is not None:
                        text = _decode_node_text(orig).strip()
                        if text:
                            names.append(text)
            self._emit_edge(
                node=node,
                edge_kind="NAMED_IMPORT",
                raw_specifier=specifier,
                imported_names=names,
                resolution_status="UNRESOLVED",
            )
            emitted = True

        if not emitted:
            self._emit_edge(
                node=node,
                edge_kind="STATIC_IMPORT",
                raw_specifier=specifier,
                imported_names=[],
                resolution_status="UNRESOLVED",
            )

    def _handle_export_statement(self, node: Node) -> None:
        source_node = node.child_by_field_name("source")
        if source_node is not None:
            specifier = _extract_string_literal(source_node)
            if specifier is None:
                return
            names: list[str] = []
            export_clause = _find_child_by_type(node, "export_clause")
            if export_clause is not None:
                for spec in export_clause.children:
                    if spec.type == "export_specifier":
                        orig = spec.child_by_field_name("name")
                        if orig is not None:
                            text = _decode_node_text(orig).strip()
                            if text:
                                names.append(text)
            elif any(child.type == "*" for child in node.children):
                names.append("*")

            self._emit_edge(
                node=node,
                edge_kind="RE_EXPORT",
                raw_specifier=specifier,
                imported_names=names,
                resolution_status="UNRESOLVED",
            )
            return

        # Local export declaration (no external module specifier)
        names = []
        export_clause = _find_child_by_type(node, "export_clause")
        if export_clause is not None:
            for spec in export_clause.children:
                if spec.type == "export_specifier":
                    orig = spec.child_by_field_name("name")
                    if orig is not None:
                        text = _decode_node_text(orig).strip()
                        if text:
                            names.append(text)
        elif any(child.type == "default" for child in node.children):
            names.append("default")

        self._emit_edge(
            node=node,
            edge_kind="EXPORT_DECLARATION",
            raw_specifier=None,
            imported_names=names,
            resolution_status="NOT_APPLICABLE",
        )

    def _handle_call_expression(self, node: Node) -> None:
        fn_node = node.child_by_field_name("function")
        args_node = node.child_by_field_name("arguments")
        if fn_node is None or args_node is None:
            return

        arg_nodes = [
            child for child in args_node.children if child.type not in ("(", ")", ",", "comment")
        ]
        if not arg_nodes:
            return

        if fn_node.type == "import":
            specifier = _extract_string_literal(arg_nodes[0])
            self._emit_edge(
                node=node,
                edge_kind="DYNAMIC_IMPORT",
                raw_specifier=specifier,
                imported_names=[],
                resolution_status="UNRESOLVED" if specifier is not None else "DYNAMIC_EXPRESSION",
            )
            return

        if (
            fn_node.type == "identifier"
            and _decode_node_text(fn_node).strip() == "require"
            and len(arg_nodes) == 1
        ):
            # Conservative syntactic candidate policy: emit bare 1-arg `require(...)` calls as
            # syntactic COMMONJS_REQUIRE candidates (semanticSource=None, resolvedTargetPath=None).
            # Member calls like `obj.require(...)` are excluded, while locally shadowed `require`
            # bindings are not resolved without semantic binding analysis.
            specifier = _extract_string_literal(arg_nodes[0])
            self._emit_edge(
                node=node,
                edge_kind="COMMONJS_REQUIRE",
                raw_specifier=specifier,
                imported_names=[],
                resolution_status="UNRESOLVED" if specifier is not None else "DYNAMIC_EXPRESSION",
            )

    def on_enter(self, node: Node, _depth: int) -> bool:
        ntype = node.type
        if ntype == "ERROR" or node.is_missing:
            return False

        if ntype == "import_statement":
            self._handle_import_statement(node)
            return False

        if ntype == "export_statement":
            self._handle_export_statement(node)
            return False

        if ntype == "call_expression":
            self._handle_call_expression(node)
            return True

        return True

    def on_exit(self, _node: Node, _depth: int) -> None:
        return None


def extract_module_edges(
    root: Node,
    *,
    revision_id: UUID,
    file_path: str,
    analyzer_version: SemVerStr,
    line_index: LineIndex,
    budget: ResourceBudget,
) -> EdgeExtractionResult:
    """Extract structural ExtractedModuleEdge records deterministically from a Tree-sitter CST."""
    visitor = _EdgeVisitor(
        revision_id=revision_id,
        file_path=file_path,
        analyzer_version=analyzer_version,
        line_index=line_index,
    )

    walk_result = walk_tree_iterative(
        root,
        file_path=file_path,
        line_index=line_index,
        budget=budget,
        visitor=visitor,
    )

    diagnostics = list(walk_result.diagnostics)
    if walk_result.status == "ABORTED":
        reason = walk_result.abort_reason or "AST_NODE_LIMIT_EXCEEDED"
        diagnostics.append(
            ParseDiagnostic(
                file_path=file_path,
                severity="ERROR",
                code=reason,
                message=f"Module-edge extraction aborted: {reason}",
                start_line=None,
                start_column=None,
                source="TREE_SITTER",
            )
        )
        return EdgeExtractionResult(
            status="ABORTED",
            edges=[],
            diagnostics=diagnostics,
            has_syntax_errors=walk_result.has_syntax_errors,
            abort_reason=reason,
        )

    return EdgeExtractionResult(
        status="COMPLETED",
        edges=visitor.edges,
        diagnostics=diagnostics,
        has_syntax_errors=walk_result.has_syntax_errors,
    )
