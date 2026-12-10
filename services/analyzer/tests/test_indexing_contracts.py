import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from analyzer.schemas.indexing import (
    AnalyzerVersionInfo,
    AnalyzeSymbolsRequest,
    AnalyzeSymbolsResponse,
    ExtractedModuleEdge,
    ExtractedSymbol,
    compute_canonical_symbol_id,
    compute_effective_version_hash,
    serialize_canonical_symbol_identity,
)

FIXTURES_DIR = (
    Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "indexing"
)


def _read_fixture(filename: str) -> str:
    return (FIXTURES_DIR / filename).read_text(encoding="utf-8")


def test_all_shared_golden_fixtures_are_covered() -> None:
    expected = {
        "analyze-symbols-request.invalid.json",
        "analyze-symbols-request.valid.json",
        "analyze-symbols-response-degraded.valid.json",
        "analyze-symbols-response-full-missing-ts-version.invalid.json",
        "analyze-symbols-response-partial-degraded.valid.json",
        "analyze-symbols-response-skipped-with-reason.invalid.json",
        "analyze-symbols-response-skipped.valid.json",
        "analyze-symbols-response-unicode.valid.json",
        "analyze-symbols-response.invalid.json",
        "analyze-symbols-response.valid.json",
        "canonical-symbol-id.vectors.json",
        "extracted-edge-unverified-target.invalid.json",
    }
    actual = {p.name for p in FIXTURES_DIR.glob("*.json")}
    assert actual == expected


def test_shared_analyze_symbols_request_fixtures() -> None:
    parsed = AnalyzeSymbolsRequest.model_validate_json(
        _read_fixture("analyze-symbols-request.valid.json")
    )
    assert parsed.contract_version == "v1"
    assert parsed.generation == 1
    assert len(parsed.files) == 2

    with pytest.raises(ValidationError):
        AnalyzeSymbolsRequest.model_validate_json(
            _read_fixture("analyze-symbols-request.invalid.json")
        )


def test_shared_analyze_symbols_response_fixtures() -> None:
    full = AnalyzeSymbolsResponse.model_validate_json(
        _read_fixture("analyze-symbols-response.valid.json")
    )
    assert full.semantic_status == "FULL"
    assert full.semantic_failure_reason is None
    assert full.symbols[0].syntax_source == "TREE_SITTER"
    assert full.symbols[0].semantic_source == "TS_COMPILER_API"
    assert full.module_edges[0].resolution_status == "RESOLVED_INTERNAL"
    assert full.module_edges[0].resolved_target_path == "src/helper.ts"

    degraded = AnalyzeSymbolsResponse.model_validate_json(
        _read_fixture("analyze-symbols-response-degraded.valid.json")
    )
    assert degraded.semantic_status == "DEGRADED"
    assert degraded.semantic_failure_reason is not None
    assert degraded.symbols[0].syntax_source == "TREE_SITTER"
    assert degraded.symbols[0].semantic_source is None
    assert degraded.module_edges[0].resolved_target_path is None

    partial = AnalyzeSymbolsResponse.model_validate_json(
        _read_fixture("analyze-symbols-response-partial-degraded.valid.json")
    )
    assert partial.semantic_status == "DEGRADED"
    assert partial.version_info.typescript_version == "5.7.3"
    assert partial.symbols[0].semantic_source == "TS_COMPILER_API"
    assert partial.symbols[1].semantic_source is None

    skipped = AnalyzeSymbolsResponse.model_validate_json(
        _read_fixture("analyze-symbols-response-skipped.valid.json")
    )
    assert skipped.semantic_status == "SKIPPED"
    assert skipped.semantic_failure_reason is None

    unicode_resp = AnalyzeSymbolsResponse.model_validate_json(
        _read_fixture("analyze-symbols-response-unicode.valid.json")
    )
    assert unicode_resp.symbols[0].name == "café"
    assert unicode_resp.symbols[0].start_column == 12
    assert unicode_resp.symbols[0].end_column == 46

    for invalid_file in (
        "analyze-symbols-response.invalid.json",
        "analyze-symbols-response-full-missing-ts-version.invalid.json",
        "analyze-symbols-response-skipped-with-reason.invalid.json",
    ):
        with pytest.raises(ValidationError):
            AnalyzeSymbolsResponse.model_validate_json(_read_fixture(invalid_file))


def test_rejects_unverified_resolved_target_path() -> None:
    with pytest.raises(ValidationError):
        ExtractedModuleEdge.model_validate_json(
            _read_fixture("extracted-edge-unverified-target.invalid.json")
        )


def test_shared_canonical_symbol_id_golden_vectors() -> None:
    data: dict[str, list[dict[str, Any]]] = json.loads(
        _read_fixture("canonical-symbol-id.vectors.json")
    )
    for vector in data["vectors"]:
        inp = vector["input"]
        serialized = serialize_canonical_symbol_identity(
            file_path=inp["filePath"],
            scope_path=inp["scopePath"],
            kind=inp["kind"],
            name=inp["name"],
            overload_index=inp["overloadIndex"],
        )
        symbol_id = compute_canonical_symbol_id(
            file_path=inp["filePath"],
            scope_path=inp["scopePath"],
            kind=inp["kind"],
            name=inp["name"],
            overload_index=inp["overloadIndex"],
        )
        assert serialized == vector["expectedSerialized"]
        assert symbol_id == vector["expectedSymbolId"]


def test_canonical_symbol_id_and_effective_version_hash() -> None:
    base = compute_canonical_symbol_id(
        file_path="src/app.ts",
        scope_path=["CLASS:Service#0"],
        kind="METHOD",
        name="handle",
        overload_index=0,
    )
    assert len(base) == 64
    assert (
        compute_canonical_symbol_id(
            file_path="/src\\app.ts",
            scope_path=["CLASS:Service#0"],
            kind="METHOD",
            name="handle",
            overload_index=0,
        )
        == base
    )
    assert (
        compute_canonical_symbol_id(
            file_path="src/app.ts",
            scope_path=["CLASS:Service#0"],
            kind="METHOD",
            name="handle",
            overload_index=1,
        )
        != base
    )
    assert compute_canonical_symbol_id(
        file_path="src/app.ts",
        scope_path=[],
        kind="FUNCTION",
        name=None,
        overload_index=0,
    ) != compute_canonical_symbol_id(
        file_path="src/app.ts",
        scope_path=[],
        kind="FUNCTION",
        name=None,
        overload_index=1,
    )

    info = AnalyzerVersionInfo(
        contract_version="v1",
        analyzer_version="0.1.0",
        normalization_version="1.0.0",
        tree_sitter_version="0.24.0",
        ts_grammar_version="0.23.2",
        js_grammar_version="0.23.1",
        typescript_version="5.7.3",
        effective_version_hash="0" * 64,
    )
    h1 = compute_effective_version_hash(info)
    h2 = compute_effective_version_hash(info.model_copy(update={"ts_grammar_version": "0.23.3"}))
    assert len(h1) == 64
    assert h1 != h2


def test_rejects_short_symbol_id() -> None:
    with pytest.raises(ValidationError):
        ExtractedSymbol.model_validate(
            {
                "symbolId": "a" * 32,
                "revisionId": "11111111-1111-4111-8111-111111111111",
                "filePath": "src/app.ts",
                "name": "fn",
                "fullyQualifiedName": None,
                "kind": "FUNCTION",
                "visibility": None,
                "isExported": True,
                "isDefaultExport": False,
                "parentSymbolId": None,
                "overloadIndex": 0,
                "signature": None,
                "parameters": [],
                "returnType": None,
                "startLine": 1,
                "startColumn": 1,
                "endLine": 1,
                "endColumn": 10,
                "language": "typescript",
                "syntaxSource": "TREE_SITTER",
                "semanticSource": None,
                "analyzerVersion": "0.1.0",
            }
        )
