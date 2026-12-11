import time

from analyzer.engine.coordinates import CoordinateError, LineIndex
from analyzer.engine.edge_extractor import extract_module_edges
from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.limits import CooperativeDeadline, ResourceBudget, parse_with_budget
from analyzer.engine.symbol_extractor import extract_symbols
from analyzer.schemas.indexing import (
    INDEXING_CONTRACT_VERSION,
    AnalyzerVersionInfo,
    AnalyzeSymbolsRequest,
    AnalyzeSymbolsResponse,
    ExtractedModuleEdge,
    ExtractedSymbol,
    ParseDiagnostic,
    compute_effective_version_hash,
)

NORMALIZATION_VERSION = "1.0.0"


def build_version_info(
    *,
    analyzer_version: str,
    registry: GrammarRegistry,
) -> AnalyzerVersionInfo:
    """Build AnalyzerVersionInfo with dynamic grammar metadata and effectiveVersionHash."""
    meta = registry.get_version_metadata()
    placeholder = AnalyzerVersionInfo(
        contract_version=INDEXING_CONTRACT_VERSION,
        analyzer_version=analyzer_version,
        normalization_version=NORMALIZATION_VERSION,
        tree_sitter_version=meta.tree_sitter_version,
        ts_grammar_version=meta.ts_grammar_version,
        js_grammar_version=meta.js_grammar_version,
        typescript_version=None,
        effective_version_hash="0" * 64,
    )
    effective_hash = compute_effective_version_hash(placeholder)
    return placeholder.model_copy(update={"effective_version_hash": effective_hash})


def run_analysis_batch(
    request: AnalyzeSymbolsRequest,
    *,
    registry: GrammarRegistry | None = None,
) -> AnalyzeSymbolsResponse:
    """Execute deterministic Tree-sitter structural extraction for a validated request batch."""
    started_s = time.monotonic()
    reg = registry if registry is not None else GrammarRegistry()
    version_info = build_version_info(analyzer_version=request.analyzer_version, registry=reg)

    budget = ResourceBudget(
        max_file_bytes=request.limits.max_file_bytes,
        max_ast_nodes=request.limits.max_ast_nodes,
        per_file_parse_timeout_ms=request.limits.parse_timeout_ms,
        batch_timeout_ms=request.limits.parse_timeout_ms * max(len(request.files), 1),
    )
    batch_deadline_s = started_s + (budget.batch_timeout_ms / 1000.0)

    symbols: list[ExtractedSymbol] = []
    module_edges: list[ExtractedModuleEdge] = []
    diagnostics: list[ParseDiagnostic] = []
    indexed_file_count = 0

    for source_file in request.files:
        try:
            source_bytes = source_file.content.encode("utf-8", errors="strict")
        except UnicodeEncodeError as exc:
            diagnostics.append(
                ParseDiagnostic(
                    file_path=source_file.path,
                    severity="ERROR",
                    code="INVALID_ENCODING",
                    message=f"Source content cannot be encoded as valid UTF-8: {exc}",
                    start_line=None,
                    start_column=None,
                    source="READER",
                )
            )
            continue

        try:
            line_index = LineIndex.from_bytes(source_bytes)
        except CoordinateError as exc:
            diagnostics.append(
                ParseDiagnostic(
                    file_path=source_file.path,
                    severity="ERROR",
                    code="INVALID_ENCODING",
                    message=str(exc),
                    start_line=None,
                    start_column=None,
                    source="READER",
                )
            )
            continue

        parser = reg.create_parser(source_file.language)
        deadline = CooperativeDeadline(
            per_file_timeout_ms=budget.per_file_parse_timeout_ms,
            batch_deadline_s=batch_deadline_s,
        )
        outcome = parse_with_budget(
            parser,
            source_bytes,
            budget=budget,
            deadline=deadline,
        )
        if outcome.status == "ABORTED" or outcome.tree is None:
            reason = outcome.abort_reason or "PARSE_DEADLINE_EXCEEDED"
            diagnostics.append(
                ParseDiagnostic(
                    file_path=source_file.path,
                    severity="ERROR",
                    code=reason,
                    message=f"Tree-sitter parse aborted: {reason}",
                    start_line=None,
                    start_column=None,
                    source="TREE_SITTER",
                )
            )
            continue

        sym_res = extract_symbols(
            outcome.tree.root_node,
            revision_id=request.revision_id,
            file_path=source_file.path,
            language=source_file.language,
            analyzer_version=request.analyzer_version,
            line_index=line_index,
            budget=budget,
        )
        edge_res = extract_module_edges(
            outcome.tree.root_node,
            revision_id=request.revision_id,
            file_path=source_file.path,
            analyzer_version=request.analyzer_version,
            line_index=line_index,
            budget=budget,
        )

        if sym_res.status == "ABORTED" or edge_res.status == "ABORTED":
            # Emit abort diagnostics without leaking partial symbols/edges for aborted files
            seen_msgs: set[tuple[str, str, int | None, int | None]] = set()
            for diag in [*sym_res.diagnostics, *edge_res.diagnostics]:
                key = (diag.file_path, diag.code, diag.start_line, diag.start_column)
                if key not in seen_msgs:
                    seen_msgs.add(key)
                    diagnostics.append(diag)
            continue

        symbols.extend(sym_res.symbols)
        module_edges.extend(edge_res.edges)

        # Deduplicate shared CST syntax diagnostics emitted by both walkers on the same file
        seen_file_diags: set[tuple[str, str, int | None, int | None]] = set()
        for diag in [*sym_res.diagnostics, *edge_res.diagnostics]:
            key = (diag.file_path, diag.code, diag.start_line, diag.start_column)
            if key not in seen_file_diags:
                seen_file_diags.add(key)
                diagnostics.append(diag)

        indexed_file_count += 1

    duration_ms = max(0, int((time.monotonic() - started_s) * 1000))
    return AnalyzeSymbolsResponse(
        contract_version=INDEXING_CONTRACT_VERSION,
        revision_id=request.revision_id,
        commit_sha=request.commit_sha,
        index_id=request.index_id,
        generation=request.generation,
        version_info=version_info,
        semantic_status="SKIPPED",
        semantic_failure_reason=None,
        indexed_file_count=indexed_file_count,
        symbols=symbols,
        module_edges=module_edges,
        diagnostics=diagnostics,
        duration_ms=duration_ms,
    )
