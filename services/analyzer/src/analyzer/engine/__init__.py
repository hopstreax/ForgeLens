"""Analysis engine boundary (Milestone 2.1+)."""

from analyzer.engine.ast_walker import AstVisitor, WalkResult, walk_tree_iterative
from analyzer.engine.coordinates import CoordinateError, LineIndex, SourcePosition, SourceSpan
from analyzer.engine.edge_extractor import EdgeExtractionResult, extract_module_edges
from analyzer.engine.grammars import (
    GrammarEntry,
    GrammarLoadError,
    GrammarRegistry,
    GrammarVersionMetadata,
)
from analyzer.engine.limits import (
    BudgetExceededReason,
    CooperativeDeadline,
    ParseOutcome,
    ResourceBudget,
    make_chunked_reader,
    parse_with_budget,
)
from analyzer.engine.parser_runner import build_version_info, run_analysis_batch
from analyzer.engine.subprocess_host import (
    AnalyzerExecutionError,
    AnalyzerFailureCode,
    SubprocessAnalyzerHost,
    SubprocessHostConfig,
    build_sanitized_env,
)
from analyzer.engine.symbol_extractor import SymbolExtractionResult, extract_symbols

__all__ = [
    "AnalyzerExecutionError",
    "AnalyzerFailureCode",
    "AstVisitor",
    "BudgetExceededReason",
    "CoordinateError",
    "CooperativeDeadline",
    "EdgeExtractionResult",
    "GrammarEntry",
    "GrammarLoadError",
    "GrammarRegistry",
    "GrammarVersionMetadata",
    "LineIndex",
    "ParseOutcome",
    "ResourceBudget",
    "SourcePosition",
    "SourceSpan",
    "SubprocessAnalyzerHost",
    "SubprocessHostConfig",
    "SymbolExtractionResult",
    "WalkResult",
    "build_sanitized_env",
    "build_version_info",
    "extract_module_edges",
    "extract_symbols",
    "make_chunked_reader",
    "parse_with_budget",
    "run_analysis_batch",
    "walk_tree_iterative",
]
