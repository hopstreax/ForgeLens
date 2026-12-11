from pathlib import Path
from uuid import UUID

from analyzer.engine.coordinates import LineIndex
from analyzer.engine.edge_extractor import EdgeExtractionResult, extract_module_edges
from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.limits import ResourceBudget
from analyzer.schemas.indexing import SupportedSourceLanguage

CORPUS_DIR = Path(__file__).resolve().parent / "fixtures" / "corpus"
REVISION_ID = UUID("11111111-1111-4111-8111-111111111111")
ANALYZER_VERSION = "0.1.0"


def _extract_edges(
    source: bytes,
    *,
    file_path: str,
    language: SupportedSourceLanguage,
    budget: ResourceBudget | None = None,
) -> EdgeExtractionResult:
    registry = GrammarRegistry()
    parser = registry.create_parser(language)
    tree = parser.parse(source)
    return extract_module_edges(
        tree.root_node,
        revision_id=REVISION_ID,
        file_path=file_path,
        analyzer_version=ANALYZER_VERSION,
        line_index=LineIndex.from_bytes(source),
        budget=budget or ResourceBudget(),
    )


def test_extracts_static_named_default_namespace_and_reexport_edges() -> None:
    res = _extract_edges(
        (CORPUS_DIR / "basic.ts").read_bytes(),
        file_path="src/basic.ts",
        language="typescript",
    )
    assert res.status == "COMPLETED"
    assert all(e.resolved_target_path is None for e in res.edges)
    assert all(e.syntax_source == "TREE_SITTER" and e.semantic_source is None for e in res.edges)

    kinds = [
        (e.edge_kind, e.raw_specifier, tuple(e.imported_names), e.resolution_status)
        for e in res.edges
    ]
    assert ("DEFAULT_IMPORT", "./helper", ("defExport",), "UNRESOLVED") in kinds
    assert ("NAMED_IMPORT", "./helper", ("helper", "HelperOpt"), "UNRESOLVED") in kinds
    assert ("NAMESPACE_IMPORT", "./utils", ("*",), "UNRESOLVED") in kinds
    assert ("STATIC_IMPORT", "./polyfill", (), "UNRESOLVED") in kinds
    assert ("RE_EXPORT", "./helper", ("helper",), "UNRESOLVED") in kinds
    assert ("RE_EXPORT", "./reexports", ("*",), "UNRESOLVED") in kinds


def test_extracts_dynamic_imports_and_commonjs_require_conservatively() -> None:
    res = _extract_edges(
        (CORPUS_DIR / "legacy_cjs.js").read_bytes(),
        file_path="src/legacy_cjs.js",
        language="javascript",
    )
    assert res.status == "COMPLETED"

    summary = [(e.edge_kind, e.raw_specifier, e.resolution_status) for e in res.edges]
    assert ("COMMONJS_REQUIRE", "fs", "UNRESOLVED") in summary
    assert ("COMMONJS_REQUIRE", None, "DYNAMIC_EXPRESSION") in summary
    assert ("DYNAMIC_IMPORT", "./lazy", "UNRESOLVED") in summary
    # obj.require("not-a-module") must NOT be misclassified as COMMONJS_REQUIRE
    assert ("COMMONJS_REQUIRE", "not-a-module", "UNRESOLVED") not in summary
    assert all(e.resolved_target_path is None for e in res.edges)


def test_extracts_local_export_declarations_with_not_applicable_resolution() -> None:
    src = b"const a = 1;\nexport { a };\nexport default a;\n"
    res = _extract_edges(src, file_path="src/local_exp.ts", language="typescript")
    assert res.status == "COMPLETED"
    assert len(res.edges) == 2
    assert all(e.edge_kind == "EXPORT_DECLARATION" for e in res.edges)
    assert all(e.raw_specifier is None for e in res.edges)
    assert all(e.resolution_status == "NOT_APPLICABLE" for e in res.edges)


def test_edge_extraction_aborts_cleanly_on_ast_limit() -> None:
    res = _extract_edges(
        (CORPUS_DIR / "basic.ts").read_bytes(),
        file_path="src/basic.ts",
        language="typescript",
        budget=ResourceBudget(max_ast_nodes=4),
    )
    assert res.status == "ABORTED"
    assert res.abort_reason == "AST_NODE_LIMIT_EXCEEDED"
    assert res.edges == []


def test_commonjs_require_ambiguity_conservative_candidate_policy() -> None:
    src = b"""
const a = require("pkg-a");
obj.require("not-cjs");
const b = require(dynVar);
function require(x) { return x; }
function outer(require) {
  return require("shadowed-pkg");
}
"""
    res = _extract_edges(src, file_path="src/req_ambig.js", language="javascript")
    assert res.status == "COMPLETED"
    summary = [
        (e.edge_kind, e.raw_specifier, e.resolution_status, e.resolved_target_path)
        for e in res.edges
    ]
    assert ("COMMONJS_REQUIRE", "pkg-a", "UNRESOLVED", None) in summary
    assert ("COMMONJS_REQUIRE", None, "DYNAMIC_EXPRESSION", None) in summary
    assert ("COMMONJS_REQUIRE", "shadowed-pkg", "UNRESOLVED", None) in summary
    assert ("COMMONJS_REQUIRE", "not-cjs", "UNRESOLVED", None) not in summary
    assert all(e.semantic_source is None and e.syntax_source == "TREE_SITTER" for e in res.edges)
