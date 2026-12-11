from pathlib import Path
from uuid import UUID

from analyzer.engine.coordinates import LineIndex
from analyzer.engine.grammars import GrammarRegistry
from analyzer.engine.limits import ResourceBudget
from analyzer.engine.symbol_extractor import SymbolExtractionResult, extract_symbols
from analyzer.schemas.indexing import SupportedSourceLanguage

CORPUS_DIR = Path(__file__).resolve().parent / "fixtures" / "corpus"
REVISION_ID = UUID("11111111-1111-4111-8111-111111111111")
ANALYZER_VERSION = "0.1.0"


def _extract_from_bytes(
    source: bytes,
    *,
    file_path: str,
    language: SupportedSourceLanguage,
    budget: ResourceBudget | None = None,
) -> SymbolExtractionResult:
    registry = GrammarRegistry()
    parser = registry.create_parser(language)
    tree = parser.parse(source)
    return extract_symbols(
        tree.root_node,
        revision_id=REVISION_ID,
        file_path=file_path,
        language=language,
        analyzer_version=ANALYZER_VERSION,
        line_index=LineIndex.from_bytes(source),
        budget=budget or ResourceBudget(),
    )


def test_extracts_all_supported_declaration_types_from_basic_ts() -> None:
    source = (CORPUS_DIR / "basic.ts").read_bytes()
    result = _extract_from_bytes(source, file_path="src/basic.ts", language="typescript")

    assert result.status == "COMPLETED"
    assert result.has_syntax_errors is False
    assert result.diagnostics == []

    by_name = {(s.kind, s.name): s for s in result.symbols}
    assert ("INTERFACE", "UserRecord") in by_name
    assert ("PROPERTY", "id") in by_name
    assert ("METHOD", "label") in by_name
    assert ("TYPE_ALIAS", "UserId") in by_name
    assert ("ENUM", "Role") in by_name
    assert ("ENUM_MEMBER", "ADMIN") in by_name
    assert ("ENUM_MEMBER", "MEMBER") in by_name
    assert ("NAMESPACE", "Internal") in by_name
    assert ("CONSTANT", "version") in by_name
    assert ("CLASS", "UserService") in by_name
    assert ("PROPERTY", "prefix") in by_name
    assert ("METHOD", "constructor") in by_name
    assert ("METHOD", "loadUser") in by_name
    assert ("FUNCTION", "arrowGreet") in by_name
    assert ("FUNCTION", "idGenerator") in by_name
    assert ("VARIABLE", "mutableCounter") in by_name

    # Arrow function deduplication: arrowGreet must not also appear as CONSTANT
    assert ("CONSTANT", "arrowGreet") not in by_name

    # Parent relationships & visibility
    user_service = by_name[("CLASS", "UserService")]
    prefix_prop = by_name[("PROPERTY", "prefix")]
    load_user = by_name[("METHOD", "loadUser")]
    assert prefix_prop.parent_symbol_id == user_service.symbol_id
    assert prefix_prop.visibility == "PRIVATE"
    assert load_user.parent_symbol_id == user_service.symbol_id
    assert load_user.visibility == "PUBLIC"
    assert load_user.return_type == "Promise<UserRecord>"

    # Provenance & export flags
    assert user_service.is_exported is True
    assert user_service.is_default_export is False
    assert all(
        s.syntax_source == "TREE_SITTER" and s.semantic_source is None for s in result.symbols
    )

    # Arrow function parameters
    arrow_fn = by_name[("FUNCTION", "arrowGreet")]
    assert [p.name for p in arrow_fn.parameters] == ["name", "tags"]
    assert arrow_fn.parameters[0].optional is True
    assert arrow_fn.parameters[1].rest is True


def test_extracts_tsx_jsx_and_cjs_corpus_files() -> None:
    tsx_res = _extract_from_bytes(
        (CORPUS_DIR / "component.tsx").read_bytes(),
        file_path="src/component.tsx",
        language="tsx",
    )
    tsx_map = {s.name: s for s in tsx_res.symbols}
    assert tsx_map["PrimaryButton"].kind == "FUNCTION"
    assert tsx_map["PrimaryButton"].is_exported is True
    assert tsx_map["AppShell"].is_exported is True
    assert tsx_map["AppShell"].is_default_export is True

    jsx_res = _extract_from_bytes(
        (CORPUS_DIR / "component.jsx").read_bytes(),
        file_path="src/component.jsx",
        language="jsx",
    )
    assert any(s.name == "CounterCard" and s.kind == "FUNCTION" for s in jsx_res.symbols)

    cjs_res = _extract_from_bytes(
        (CORPUS_DIR / "legacy_cjs.js").read_bytes(),
        file_path="src/legacy_cjs.js",
        language="javascript",
    )
    cjs_names = {(s.kind, s.name) for s in cjs_res.symbols}
    assert ("FUNCTION", "loadConfig") in cjs_names
    assert ("FUNCTION", "formatName") in cjs_names
    assert ("VARIABLE", "globalFlag") in cjs_names


def test_overloads_distinct_scopes_and_anonymous_declarations() -> None:
    source = (CORPUS_DIR / "overloads_and_scopes.ts").read_bytes()
    result = _extract_from_bytes(
        source, file_path="src/overloads_and_scopes.ts", language="typescript"
    )

    overloads = [s for s in result.symbols if s.name == "parseValue"]
    assert [s.overload_index for s in overloads] == [0, 1, 2]
    assert len({s.symbol_id for s in overloads}) == 3

    local_items = [s for s in result.symbols if s.name == "localItem"]
    assert len(local_items) == 2
    assert local_items[0].symbol_id != local_items[1].symbol_id

    anon = [s for s in result.symbols if s.name == "<anonymous>"]
    assert len(anon) == 1
    assert anon[0].is_exported is True
    assert anon[0].is_default_export is True


def test_symbol_id_stability_across_line_insertions() -> None:
    base_src = b"export function alpha(x: number): number {\n  return x;\n}\n"
    shifted_src = b"\n\n// unrelated comment\n" + base_src

    r1 = _extract_from_bytes(base_src, file_path="src/stab.ts", language="typescript")
    r2 = _extract_from_bytes(shifted_src, file_path="src/stab.ts", language="typescript")

    assert r1.symbols[0].symbol_id == r2.symbols[0].symbol_id
    assert r1.symbols[0].start_line == 1
    assert r2.symbols[0].start_line == 4


def test_unicode_crlf_spans_malformed_recovery_empty_and_budget_abort() -> None:
    # CRLF + supplementary emoji + accented identifier
    unicode_bytes = (CORPUS_DIR / "unicode_crlf.ts").read_bytes().replace(b"\n", b"\r\n")
    uni = _extract_from_bytes(unicode_bytes, file_path="src/unicode_crlf.ts", language="typescript")
    cafe = next(s for s in uni.symbols if s.name == "café")
    assert cafe.start_line == 1
    assert cafe.syntax_source == "TREE_SITTER"

    # Malformed source: recovers valid sibling declarations & emits diagnostics
    malformed = _extract_from_bytes(
        (CORPUS_DIR / "malformed.ts").read_bytes(),
        file_path="src/malformed.ts",
        language="typescript",
    )
    assert malformed.status == "COMPLETED"
    assert malformed.has_syntax_errors is True
    assert len(malformed.diagnostics) >= 1
    assert any(s.name == "validBeforeError" for s in malformed.symbols)

    # Empty file
    empty = _extract_from_bytes(
        (CORPUS_DIR / "empty.ts").read_bytes(),
        file_path="src/empty.ts",
        language="typescript",
    )
    assert empty.status == "COMPLETED"
    assert empty.symbols == []
    assert empty.diagnostics == []

    # AST node limit abort discards partial symbols
    aborted = _extract_from_bytes(
        (CORPUS_DIR / "basic.ts").read_bytes(),
        file_path="src/basic.ts",
        language="typescript",
        budget=ResourceBudget(max_ast_nodes=5),
    )
    assert aborted.status == "ABORTED"
    assert aborted.abort_reason == "AST_NODE_LIMIT_EXCEEDED"
    assert aborted.symbols == []


def test_adversarial_malformed_recovery_and_no_fabricated_identifiers() -> None:
    cases = [
        # Malformed expression inside an otherwise valid function + nested valid fn
        (
            b"export function outer(a: number) {\n"
            b"  const x = ;\n"
            b"  function inner() { return a; }\n"
            b"  return 1;\n"
            b"}\n"
        ),
        # Multiple valid declarations separated by malformed regions
        b"function a() {}\nconst = ;\nfunction b() {}\nclass C { broken( }\nfunction c() {}\n",
        # Missing identifier / delimiter in named declarations must not fabricate <anonymous>
        b"interface {}\nclass { m() {} }\n",
    ]

    r1 = _extract_from_bytes(cases[0], file_path="src/adv1.ts", language="typescript")
    assert r1.status == "COMPLETED"
    assert r1.has_syntax_errors is True
    assert len(r1.diagnostics) >= 1
    assert any(s.name == "outer" and s.kind == "FUNCTION" for s in r1.symbols)
    assert any(s.name == "inner" and s.kind == "FUNCTION" for s in r1.symbols)

    r2 = _extract_from_bytes(cases[1], file_path="src/adv2.ts", language="typescript")
    assert r2.status == "COMPLETED"
    assert r2.has_syntax_errors is True
    names2 = {(s.kind, s.name) for s in r2.symbols}
    assert ("FUNCTION", "a") in names2
    assert ("FUNCTION", "b") in names2
    assert ("CLASS", "C") in names2
    assert ("FUNCTION", "c") in names2

    r3 = _extract_from_bytes(cases[2], file_path="src/adv3.ts", language="typescript")
    assert all(s.name != "<anonymous>" for s in r3.symbols)


def test_trailing_export_second_pass_updates_only_top_level_symbols() -> None:
    source = b"""
function calculate() {
  function localShadow() {}
  return 42;
}
function aliasedFn() { return 1; }
function defTarget() { return 2; }
function outer() {
  function calculate() { return 0; }
}
export { calculate, aliasedFn as publicAlias };
export default defTarget;
export { externalSym } from "./other";
"""
    res1 = _extract_from_bytes(source, file_path="src/exp.ts", language="typescript")
    res2 = _extract_from_bytes(source, file_path="src/exp.ts", language="typescript")
    assert res1.symbols == res2.symbols

    top_calcs = [s for s in res1.symbols if s.name == "calculate" and s.parent_symbol_id is None]
    nested_calcs = [
        s for s in res1.symbols if s.name == "calculate" and s.parent_symbol_id is not None
    ]
    assert len(top_calcs) == 1
    assert top_calcs[0].is_exported is True
    assert top_calcs[0].is_default_export is False

    # Nested same-name declaration must NOT be marked exported
    assert len(nested_calcs) == 1
    assert nested_calcs[0].is_exported is False

    aliased = next(s for s in res1.symbols if s.name == "aliasedFn")
    assert aliased.is_exported is True

    def_target = next(s for s in res1.symbols if s.name == "defTarget")
    assert def_target.is_exported is True
    assert def_target.is_default_export is True
