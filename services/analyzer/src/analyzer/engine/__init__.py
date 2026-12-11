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
from analyzer.engine.symbol_extractor import SymbolExtractionResult, extract_symbols

__all__ = [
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
    "SymbolExtractionResult",
    "WalkResult",
    "extract_module_edges",
    "extract_symbols",
    "make_chunked_reader",
    "parse_with_budget",
    "walk_tree_iterative",
]
