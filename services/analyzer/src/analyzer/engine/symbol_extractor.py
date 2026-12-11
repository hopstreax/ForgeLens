from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from tree_sitter import Node

from analyzer.engine.ast_walker import walk_tree_iterative
from analyzer.engine.coordinates import LineIndex
from analyzer.engine.limits import BudgetExceededReason, ResourceBudget
from analyzer.schemas.indexing import (
    ExtractedSymbol,
    ParseDiagnostic,
    SemVerStr,
    SupportedSourceLanguage,
    SymbolKind,
    SymbolParameter,
    SymbolVisibility,
    compute_canonical_symbol_id,
)

_BLOCK_SCOPE_TYPES = frozenset(
    {
        "statement_block",
        "if_statement",
        "for_statement",
        "for_in_statement",
        "while_statement",
        "do_statement",
        "try_statement",
        "catch_clause",
        "switch_case",
        "switch_default",
    }
)


@dataclass(frozen=True, slots=True)
class SymbolExtractionResult:
    status: Literal["COMPLETED", "ABORTED"]
    symbols: list[ExtractedSymbol]
    diagnostics: list[ParseDiagnostic]
    has_syntax_errors: bool
    abort_reason: BudgetExceededReason | None = None


@dataclass(slots=True)
class _ScopeFrame:
    depth: int
    token: str
    symbol_id: str | None
    block_counter: int = 0


def _valid_identifier(name_node: Node | None) -> str | None:
    if name_node is None or name_node.is_missing:
        return None
    text = _decode_node_text(name_node).strip()
    return text if text else None


def _decode_node_text(node: Node) -> str:
    if node.text is None:
        return ""
    return node.text.decode("utf-8", errors="replace")


def _extract_visibility(node: Node) -> SymbolVisibility | None:
    for child in node.children:
        if child.type == "accessibility_modifier":
            text = _decode_node_text(child).strip().lower()
            if text == "public":
                return "PUBLIC"
            if text == "protected":
                return "PROTECTED"
            if text == "private":
                return "PRIVATE"
    return None


def _extract_type_text(type_annotation_node: Node | None) -> str | None:
    if type_annotation_node is None:
        return None
    raw = _decode_node_text(type_annotation_node).strip()
    if raw.startswith(":"):
        raw = raw[1:].strip()
    return raw if raw else None


def _extract_parameters(params_node: Node | None) -> list[SymbolParameter]:
    if params_node is None:
        return []
    params: list[SymbolParameter] = []
    for child in params_node.children:
        ctype = child.type
        if ctype in ("required_parameter", "optional_parameter", "rest_parameter"):
            optional = ctype == "optional_parameter" or any(c.type == "?" for c in child.children)
            pat = child.child_by_field_name("pattern")
            name = _decode_node_text(pat).strip() if pat is not None else ""
            if not name:
                for sub in child.children:
                    if sub.type in (
                        "identifier",
                        "rest_pattern",
                        "object_pattern",
                        "array_pattern",
                    ):
                        name = _decode_node_text(sub).strip()
                        break
            rest = (
                ctype == "rest_parameter"
                or (pat is not None and pat.type == "rest_pattern")
                or any(c.type == "..." for c in child.children)
                or name.startswith("...")
            )
            if name.startswith("..."):
                name = name[3:].strip()
            type_ann = child.child_by_field_name("type")
            type_text = _extract_type_text(type_ann)
            if name:
                params.append(
                    SymbolParameter(
                        name=name,
                        type_text=type_text,
                        optional=optional,
                        rest=rest,
                    )
                )
        elif ctype == "identifier":
            name = _decode_node_text(child).strip()
            if name:
                params.append(
                    SymbolParameter(name=name, type_text=None, optional=False, rest=False)
                )
        elif ctype == "rest_pattern":
            name = _decode_node_text(child).strip().lstrip(".").strip()
            if name:
                params.append(SymbolParameter(name=name, type_text=None, optional=False, rest=True))
        elif ctype == "assignment_pattern":
            left = child.child_by_field_name("left")
            name = _decode_node_text(left).strip() if left is not None else ""
            if name:
                params.append(SymbolParameter(name=name, type_text=None, optional=True, rest=False))
    return params


def _extract_return_type(node: Node) -> str | None:
    ret_node = node.child_by_field_name("return_type")
    if ret_node is None:
        return None
    return _extract_type_text(ret_node)


class _SymbolVisitor:
    def __init__(
        self,
        *,
        revision_id: UUID,
        file_path: str,
        language: SupportedSourceLanguage,
        analyzer_version: SemVerStr,
        line_index: LineIndex,
    ) -> None:
        self._revision_id = revision_id
        self._file_path = file_path
        self._language = language
        self._analyzer_version = analyzer_version
        self._line_index = line_index

        self.symbols: list[ExtractedSymbol] = []
        self._scope_stack: list[_ScopeFrame] = []
        self._root_block_counter = 0
        self._overload_counters: dict[tuple[tuple[str, ...], SymbolKind, str], int] = {}
        self._export_targets: dict[int, tuple[bool, bool]] = {}
        self._skip_fn_nodes: set[int] = set()
        self._top_level_symbol_indices: set[int] = set()
        self._top_level_export_names: set[str] = set()
        self._top_level_default_export_names: set[str] = set()

    def _current_scope_path(self) -> list[str]:
        return [f.token for f in self._scope_stack]

    def _current_parent_symbol_id(self) -> str | None:
        for frame in reversed(self._scope_stack):
            if frame.symbol_id is not None:
                return frame.symbol_id
        return None

    def _next_overload_index(self, scope_path: list[str], kind: SymbolKind, name: str) -> int:
        key = (tuple(scope_path), kind, name)
        idx = self._overload_counters.get(key, 0)
        self._overload_counters[key] = idx + 1
        return idx

    def _emit_symbol(
        self,
        *,
        node: Node,
        kind: SymbolKind,
        name: str | None,
        is_exported: bool,
        is_default_export: bool,
        visibility: SymbolVisibility | None = None,
        parameters: list[SymbolParameter] | None = None,
        return_type: str | None = None,
    ) -> str:
        scope_path = self._current_scope_path()
        parent_symbol_id = self._current_parent_symbol_id()
        canonical_name = name if name else "<anonymous>"
        overload_index = self._next_overload_index(scope_path, kind, canonical_name)
        symbol_id = compute_canonical_symbol_id(
            file_path=self._file_path,
            scope_path=scope_path,
            kind=kind,
            name=canonical_name,
            overload_index=overload_index,
        )
        span = self._line_index.span_from_bytes(node.start_byte, node.end_byte)
        if not scope_path:
            self._top_level_symbol_indices.add(len(self.symbols))
        self.symbols.append(
            ExtractedSymbol(
                symbol_id=symbol_id,
                revision_id=self._revision_id,
                file_path=self._file_path,
                name=canonical_name,
                fully_qualified_name=None,
                kind=kind,
                visibility=visibility,
                is_exported=is_exported,
                is_default_export=is_default_export,
                parent_symbol_id=parent_symbol_id,
                overload_index=overload_index,
                signature=None,
                parameters=parameters if parameters is not None else [],
                return_type=return_type,
                start_line=span.start_line,
                start_column=span.start_column,
                end_line=span.end_line,
                end_column=span.end_column,
                language=self._language,
                syntax_source="TREE_SITTER",
                semantic_source=None,
                analyzer_version=self._analyzer_version,
            )
        )
        return symbol_id

    def _push_decl_scope(self, depth: int, kind: SymbolKind, name: str, symbol_id: str) -> None:
        # Derive the overload index from the last emitted symbol if it matches
        overload_idx = self.symbols[-1].overload_index if self.symbols else 0
        self._scope_stack.append(
            _ScopeFrame(
                depth=depth,
                token=f"{kind}:{name}#{overload_idx}",
                symbol_id=symbol_id,
            )
        )

    def _push_block_scope(self, depth: int) -> None:
        if self._scope_stack:
            parent = self._scope_stack[-1]
            ordinal = parent.block_counter
            parent.block_counter += 1
        else:
            ordinal = self._root_block_counter
            self._root_block_counter += 1
        self._scope_stack.append(
            _ScopeFrame(
                depth=depth,
                token=f"BLOCK#{ordinal}",
                symbol_id=None,
            )
        )

    def on_enter(self, node: Node, depth: int) -> bool:
        ntype = node.type

        if ntype == "ERROR" or node.is_missing:
            return False

        if ntype == "export_statement":
            is_default = any(c.type == "default" for c in node.children)
            source_node = node.child_by_field_name("source")
            decl = node.child_by_field_name("declaration")
            val = node.child_by_field_name("value")
            target = decl if decl is not None else val
            if target is not None and source_node is None:
                if target.type == "identifier" and not self._scope_stack:
                    ident = _valid_identifier(target)
                    if ident is not None:
                        self._top_level_export_names.add(ident)
                        if is_default:
                            self._top_level_default_export_names.add(ident)
                else:
                    self._export_targets[target.id] = (True, is_default)
            elif source_node is None and not self._scope_stack:
                for child in node.children:
                    if child.type == "export_clause":
                        for spec in child.children:
                            if spec.type == "export_specifier":
                                orig = _valid_identifier(spec.child_by_field_name("name"))
                                if orig is not None:
                                    self._top_level_export_names.add(orig)
            return True

        is_exported, is_default = self._export_targets.pop(node.id, (False, False))

        if ntype in (
            "function_declaration",
            "generator_function_declaration",
            "function_signature",
        ):
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            params = _extract_parameters(node.child_by_field_name("parameters"))
            ret = _extract_return_type(node)
            sid = self._emit_symbol(
                node=node,
                kind="FUNCTION",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
                parameters=params,
                return_type=ret,
            )
            self._push_decl_scope(depth, "FUNCTION", name, sid)
            return True

        if ntype in ("function_expression", "arrow_function", "generator_function"):
            if node.id in self._skip_fn_nodes:
                self._skip_fn_nodes.discard(node.id)
                return True
            if is_exported or ntype == "function_expression":
                name_node = node.child_by_field_name("name")
                name = _decode_node_text(name_node).strip() if name_node is not None else None
                if is_exported or name:
                    params = _extract_parameters(node.child_by_field_name("parameters"))
                    ret = _extract_return_type(node)
                    sid = self._emit_symbol(
                        node=node,
                        kind="FUNCTION",
                        name=name,
                        is_exported=is_exported,
                        is_default_export=is_default,
                        parameters=params,
                        return_type=ret,
                    )
                    self._push_decl_scope(depth, "FUNCTION", name or "<anonymous>", sid)
                    return True
            return True

        if ntype in ("class_declaration", "abstract_class_declaration"):
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            sid = self._emit_symbol(
                node=node,
                kind="CLASS",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
            )
            self._push_decl_scope(depth, "CLASS", name, sid)
            return True

        if ntype in ("method_definition", "method_signature", "abstract_method_signature"):
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            params = _extract_parameters(node.child_by_field_name("parameters"))
            ret = _extract_return_type(node)
            vis = _extract_visibility(node)
            sid = self._emit_symbol(
                node=node,
                kind="METHOD",
                name=name,
                is_exported=False,
                is_default_export=False,
                visibility=vis,
                parameters=params,
                return_type=ret,
            )
            self._push_decl_scope(depth, "METHOD", name, sid)
            return True

        if ntype in ("public_field_definition", "field_definition", "property_signature"):
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            vis = _extract_visibility(node)
            ret = _extract_type_text(node.child_by_field_name("type"))
            self._emit_symbol(
                node=node,
                kind="PROPERTY",
                name=name,
                is_exported=False,
                is_default_export=False,
                visibility=vis,
                return_type=ret,
            )
            return False

        if ntype == "interface_declaration":
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            sid = self._emit_symbol(
                node=node,
                kind="INTERFACE",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
            )
            self._push_decl_scope(depth, "INTERFACE", name, sid)
            return True

        if ntype == "type_alias_declaration":
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            self._emit_symbol(
                node=node,
                kind="TYPE_ALIAS",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
            )
            return False

        if ntype == "enum_declaration":
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            sid = self._emit_symbol(
                node=node,
                kind="ENUM",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
            )
            self._push_decl_scope(depth, "ENUM", name, sid)
            return True

        if ntype == "enum_assignment":
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            self._emit_symbol(
                node=node,
                kind="ENUM_MEMBER",
                name=name,
                is_exported=False,
                is_default_export=False,
            )
            return False

        if (
            ntype == "property_identifier"
            and node.parent is not None
            and node.parent.type == "enum_body"
        ):
            name = _decode_node_text(node).strip()
            self._emit_symbol(
                node=node,
                kind="ENUM_MEMBER",
                name=name,
                is_exported=False,
                is_default_export=False,
            )
            return False

        if ntype in ("internal_module", "module"):
            name = _valid_identifier(node.child_by_field_name("name"))
            if name is None:
                return False
            sid = self._emit_symbol(
                node=node,
                kind="NAMESPACE",
                name=name,
                is_exported=is_exported,
                is_default_export=is_default,
            )
            self._push_decl_scope(depth, "NAMESPACE", name, sid)
            return True

        if ntype in ("lexical_declaration", "variable_declaration"):
            kind_kw = node.child_by_field_name("kind")
            kw_text = _decode_node_text(kind_kw).strip() if kind_kw is not None else "var"
            for child in node.children:
                if child.type == "variable_declarator":
                    self._export_targets[child.id] = (is_exported, is_default)
                    # Tag whether this declaration came from `const`
                    if kw_text == "const":
                        self._const_declarators.add(child.id)
            return True

        if ntype == "variable_declarator":
            is_const = node.id in self._const_declarators
            self._const_declarators.discard(node.id)
            name_node = node.child_by_field_name("name")
            value_node = node.child_by_field_name("value")
            if name_node is not None and name_node.type == "identifier":
                name = _decode_node_text(name_node).strip()
                has_direct_error = any(c.type == "ERROR" for c in node.children)
                if (
                    not has_direct_error
                    and value_node is not None
                    and value_node.type
                    in (
                        "arrow_function",
                        "function_expression",
                        "generator_function",
                    )
                ):
                    self._skip_fn_nodes.add(value_node.id)
                    params = _extract_parameters(value_node.child_by_field_name("parameters"))
                    ret = _extract_return_type(value_node)
                    sid = self._emit_symbol(
                        node=node,
                        kind="FUNCTION",
                        name=name,
                        is_exported=is_exported,
                        is_default_export=is_default,
                        parameters=params,
                        return_type=ret,
                    )
                    self._push_decl_scope(depth, "FUNCTION", name, sid)
                    return True

                ret = _extract_type_text(node.child_by_field_name("type"))
                self._emit_symbol(
                    node=node,
                    kind="CONSTANT" if is_const else "VARIABLE",
                    name=name,
                    is_exported=is_exported,
                    is_default_export=is_default,
                    return_type=ret,
                )
            return True

        if ntype in _BLOCK_SCOPE_TYPES:
            self._push_block_scope(depth)
            return True

        return True

    _const_declarators: set[int] = set()

    def apply_trailing_exports(self) -> None:
        """File-local second pass: associate top-level trailing `export { name }` /
        `export default name` statements with top-level declarations only.
        Never mutates nested-scope same-name declarations or re-exports.
        """
        for idx in self._top_level_symbol_indices:
            sym = self.symbols[idx]
            in_exp = sym.name in self._top_level_export_names
            in_def = sym.name in self._top_level_default_export_names
            if in_exp or in_def:
                self.symbols[idx] = sym.model_copy(
                    update={
                        "is_exported": sym.is_exported or in_exp,
                        "is_default_export": sym.is_default_export or in_def,
                    }
                )

    def on_exit(self, node: Node, depth: int) -> None:
        if self._scope_stack and self._scope_stack[-1].depth == depth:
            self._scope_stack.pop()


def extract_symbols(
    root: Node,
    *,
    revision_id: UUID,
    file_path: str,
    language: SupportedSourceLanguage,
    analyzer_version: SemVerStr,
    line_index: LineIndex,
    budget: ResourceBudget,
) -> SymbolExtractionResult:
    """Extract structural ExtractedSymbol records deterministically from a Tree-sitter CST."""
    visitor = _SymbolVisitor(
        revision_id=revision_id,
        file_path=file_path,
        language=language,
        analyzer_version=analyzer_version,
        line_index=line_index,
    )
    visitor._const_declarators = set()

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
                message=f"Symbol extraction aborted: {reason}",
                start_line=None,
                start_column=None,
                source="TREE_SITTER",
            )
        )
        return SymbolExtractionResult(
            status="ABORTED",
            symbols=[],
            diagnostics=diagnostics,
            has_syntax_errors=walk_result.has_syntax_errors,
            abort_reason=reason,
        )

    visitor.apply_trailing_exports()

    return SymbolExtractionResult(
        status="COMPLETED",
        symbols=visitor.symbols,
        diagnostics=diagnostics,
        has_syntax_errors=walk_result.has_syntax_errors,
    )
