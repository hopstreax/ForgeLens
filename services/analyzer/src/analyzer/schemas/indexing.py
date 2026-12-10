import hashlib
import json
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

INDEXING_CONTRACT_VERSION: Literal["v1"] = "v1"

SemVerStr = Annotated[str, StringConstraints(pattern=r"^\d+\.\d+\.\d+$")]
Sha256HexStr = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
SymbolIdStr = Sha256HexStr
GitObjectShaStr = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{40,64}$")]
CommitShaStr = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{40}$")]
NonEmptyStr = Annotated[str, StringConstraints(min_length=1)]

SyntaxSource = Literal["TREE_SITTER"]
SemanticSource = Literal["TS_COMPILER_API"]
SemanticEnrichmentStatus = Literal["FULL", "DEGRADED", "SKIPPED"]
SupportedSourceLanguage = Literal["typescript", "tsx", "javascript", "jsx"]

SymbolKind = Literal[
    "FUNCTION",
    "CLASS",
    "METHOD",
    "INTERFACE",
    "TYPE_ALIAS",
    "ENUM",
    "ENUM_MEMBER",
    "VARIABLE",
    "CONSTANT",
    "NAMESPACE",
    "PROPERTY",
]
SymbolVisibility = Literal["PUBLIC", "PROTECTED", "PRIVATE", "INTERNAL"]

ModuleEdgeKind = Literal[
    "STATIC_IMPORT",
    "NAMED_IMPORT",
    "DEFAULT_IMPORT",
    "NAMESPACE_IMPORT",
    "RE_EXPORT",
    "EXPORT_DECLARATION",
    "DYNAMIC_IMPORT",
    "COMMONJS_REQUIRE",
]
ModuleResolutionStatus = Literal[
    "RESOLVED_INTERNAL",
    "EXTERNAL_PACKAGE",
    "UNRESOLVED",
    "DYNAMIC_EXPRESSION",
    "NOT_APPLICABLE",
]
ParseDiagnosticSeverity = Literal["ERROR", "WARNING", "INFO"]
ParseDiagnosticSource = Literal["TREE_SITTER", "TS_COMPILER_API", "READER"]


def serialize_canonical_symbol_identity(
    *,
    file_path: str,
    scope_path: list[str] | tuple[str, ...],
    kind: SymbolKind,
    name: str | None,
    overload_index: int,
) -> str:
    """Serialize canonical symbol identity tuple matching TypeScript serialization."""
    normalized_path = file_path.replace("\\", "/").lstrip("/")
    canonical_name = name if name else "<anonymous>"
    return json.dumps(
        [
            INDEXING_CONTRACT_VERSION,
            normalized_path,
            list(scope_path),
            kind,
            canonical_name,
            overload_index,
        ],
        separators=(",", ":"),
        ensure_ascii=False,
    )


def compute_canonical_symbol_id(
    *,
    file_path: str,
    scope_path: list[str] | tuple[str, ...],
    kind: SymbolKind,
    name: str | None,
    overload_index: int,
) -> str:
    """Compute canonical 64-char SHA-256 symbolId matching TypeScript computeCanonicalSymbolId."""
    serialized = serialize_canonical_symbol_identity(
        file_path=file_path,
        scope_path=scope_path,
        kind=kind,
        name=name,
        overload_index=overload_index,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class ContractModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class SymbolParameter(ContractModel):
    name: NonEmptyStr
    type_text: NonEmptyStr | None = Field(default=None, alias="typeText")
    optional: bool
    rest: bool


class AnalyzerVersionInfo(ContractModel):
    contract_version: Literal["v1"] = Field(
        default=INDEXING_CONTRACT_VERSION,
        alias="contractVersion",
    )
    analyzer_version: SemVerStr = Field(alias="analyzerVersion")
    normalization_version: SemVerStr = Field(alias="normalizationVersion")
    tree_sitter_version: NonEmptyStr = Field(alias="treeSitterVersion")
    ts_grammar_version: NonEmptyStr = Field(alias="tsGrammarVersion")
    js_grammar_version: NonEmptyStr = Field(alias="jsGrammarVersion")
    typescript_version: NonEmptyStr | None = Field(default=None, alias="typescriptVersion")
    effective_version_hash: Sha256HexStr = Field(alias="effectiveVersionHash")


def compute_effective_version_hash(info: AnalyzerVersionInfo) -> str:
    """Compute deterministic SHA-256 fingerprint across analyzer component versions."""
    serialized = json.dumps(
        [
            info.contract_version,
            info.analyzer_version,
            info.normalization_version,
            info.tree_sitter_version,
            info.ts_grammar_version,
            info.js_grammar_version,
            info.typescript_version,
        ],
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class ExtractedSymbol(ContractModel):
    symbol_id: SymbolIdStr = Field(alias="symbolId")
    revision_id: UUID = Field(alias="revisionId")
    file_path: NonEmptyStr = Field(alias="filePath")
    name: NonEmptyStr
    fully_qualified_name: NonEmptyStr | None = Field(default=None, alias="fullyQualifiedName")
    kind: SymbolKind
    visibility: SymbolVisibility | None = None
    is_exported: bool = Field(alias="isExported")
    is_default_export: bool = Field(alias="isDefaultExport")
    parent_symbol_id: SymbolIdStr | None = Field(default=None, alias="parentSymbolId")
    overload_index: int = Field(ge=0, alias="overloadIndex")
    signature: NonEmptyStr | None = None
    parameters: list[SymbolParameter]
    return_type: NonEmptyStr | None = Field(default=None, alias="returnType")
    start_line: int = Field(ge=1, alias="startLine")
    start_column: int = Field(ge=1, alias="startColumn")
    end_line: int = Field(ge=1, alias="endLine")
    end_column: int = Field(ge=1, alias="endColumn")
    language: SupportedSourceLanguage
    syntax_source: SyntaxSource = Field(alias="syntaxSource")
    semantic_source: SemanticSource | None = Field(default=None, alias="semanticSource")
    analyzer_version: SemVerStr = Field(alias="analyzerVersion")

    @model_validator(mode="after")
    def validate_span(self) -> "ExtractedSymbol":
        if self.end_line < self.start_line or (
            self.end_line == self.start_line and self.end_column < self.start_column
        ):
            raise ValueError("Symbol end location must not precede start location")
        return self


class ExtractedModuleEdge(ContractModel):
    revision_id: UUID = Field(alias="revisionId")
    edge_kind: ModuleEdgeKind = Field(alias="edgeKind")
    source_path: NonEmptyStr = Field(alias="sourcePath")
    raw_specifier: NonEmptyStr | None = Field(default=None, alias="rawSpecifier")
    imported_names: list[NonEmptyStr] = Field(alias="importedNames")
    resolution_status: ModuleResolutionStatus = Field(alias="resolutionStatus")
    resolved_target_path: NonEmptyStr | None = Field(default=None, alias="resolvedTargetPath")
    start_line: int = Field(ge=1, alias="startLine")
    start_column: int = Field(ge=1, alias="startColumn")
    end_line: int = Field(ge=1, alias="endLine")
    end_column: int = Field(ge=1, alias="endColumn")
    syntax_source: SyntaxSource = Field(alias="syntaxSource")
    semantic_source: SemanticSource | None = Field(default=None, alias="semanticSource")
    analyzer_version: SemVerStr = Field(alias="analyzerVersion")

    @model_validator(mode="after")
    def validate_edge(self) -> "ExtractedModuleEdge":
        if self.end_line < self.start_line or (
            self.end_line == self.start_line and self.end_column < self.start_column
        ):
            raise ValueError("Edge end location must not precede start location")
        if self.resolution_status == "RESOLVED_INTERNAL" and self.resolved_target_path is None:
            raise ValueError(
                "resolvedTargetPath is required when resolutionStatus is RESOLVED_INTERNAL"
            )
        if self.resolution_status != "RESOLVED_INTERNAL" and self.resolved_target_path is not None:
            raise ValueError(
                "resolvedTargetPath must be null unless resolutionStatus is RESOLVED_INTERNAL"
            )
        return self


class ParseDiagnostic(ContractModel):
    file_path: NonEmptyStr = Field(alias="filePath")
    severity: ParseDiagnosticSeverity
    code: NonEmptyStr
    message: NonEmptyStr
    start_line: int | None = Field(default=None, ge=1, alias="startLine")
    start_column: int | None = Field(default=None, ge=1, alias="startColumn")
    source: ParseDiagnosticSource


class AnalyzeSourceFile(ContractModel):
    path: NonEmptyStr
    object_sha: GitObjectShaStr = Field(alias="objectSha")
    language: SupportedSourceLanguage
    content: str


class AnalyzeConfigFile(ContractModel):
    path: NonEmptyStr
    object_sha: GitObjectShaStr = Field(alias="objectSha")
    content: str


class AnalyzeResourceLimits(ContractModel):
    parse_timeout_ms: int = Field(ge=100, le=300000, alias="parseTimeoutMs")
    compiler_timeout_ms: int = Field(ge=100, le=300000, alias="compilerTimeoutMs")
    max_file_bytes: int = Field(ge=1024, le=52428800, alias="maxFileBytes")
    max_ast_nodes: int = Field(ge=100, le=10000000, alias="maxAstNodes")
    compiler_max_old_space_mb: int = Field(ge=64, le=4096, alias="compilerMaxOldSpaceMb")


class AnalyzeSymbolsRequest(ContractModel):
    contract_version: Literal["v1"] = Field(
        default=INDEXING_CONTRACT_VERSION,
        alias="contractVersion",
    )
    revision_id: UUID = Field(alias="revisionId")
    commit_sha: CommitShaStr = Field(alias="commitSha")
    index_id: UUID = Field(alias="indexId")
    generation: int = Field(ge=1)
    analyzer_version: SemVerStr = Field(alias="analyzerVersion")
    enable_compiler_enrichment: bool = Field(alias="enableCompilerEnrichment")
    files: list[AnalyzeSourceFile] = Field(min_length=1)
    config_files: list[AnalyzeConfigFile] = Field(alias="configFiles")
    limits: AnalyzeResourceLimits


class AnalyzeSymbolsResponse(ContractModel):
    contract_version: Literal["v1"] = Field(
        default=INDEXING_CONTRACT_VERSION,
        alias="contractVersion",
    )
    revision_id: UUID = Field(alias="revisionId")
    commit_sha: CommitShaStr = Field(alias="commitSha")
    index_id: UUID = Field(alias="indexId")
    generation: int = Field(ge=1)
    version_info: AnalyzerVersionInfo = Field(alias="versionInfo")
    semantic_status: SemanticEnrichmentStatus = Field(alias="semanticStatus")
    semantic_failure_reason: NonEmptyStr | None = Field(default=None, alias="semanticFailureReason")
    indexed_file_count: int = Field(ge=0, alias="indexedFileCount")
    symbols: list[ExtractedSymbol]
    module_edges: list[ExtractedModuleEdge] = Field(alias="moduleEdges")
    diagnostics: list[ParseDiagnostic]
    duration_ms: int = Field(ge=0, alias="durationMs")

    @model_validator(mode="after")
    def validate_semantic_status(self) -> "AnalyzeSymbolsResponse":
        if self.semantic_status == "DEGRADED" and self.semantic_failure_reason is None:
            raise ValueError("semanticFailureReason is required when semanticStatus is DEGRADED")
        if self.semantic_status == "FULL":
            if self.semantic_failure_reason is not None:
                raise ValueError("semanticFailureReason must be null when semanticStatus is FULL")
            if self.version_info.typescript_version is None:
                raise ValueError(
                    "versionInfo.typescriptVersion is required when semanticStatus is FULL"
                )
        if self.semantic_status == "SKIPPED" and self.semantic_failure_reason is not None:
            raise ValueError("semanticFailureReason must be null when semanticStatus is SKIPPED")
        return self
