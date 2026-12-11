# Milestone 2.1 Architecture: AST Parsing and Symbol Extraction

## 1. Purpose and Core Principle

ForgeLens anchors all deterministic analysis to **immutable Git commit snapshots** ([ADR 0007](../decisions/0007-commit-pinned-analysis.md)). Deterministic analysis establishes verifiable facts; AI/LLM layers (future milestones) only interpret those facts.

Milestone 2.1 builds on Milestone 1.3A (verified bare Git snapshots) and Milestone 1.3B (deterministic `COMPLETED` repository inventories) to extract normalized structural symbols, type-enriched signatures, and conservative import/export edges.

## 2. Approved Architectural Decisions

1. **Virtual Source Transfer over Bounded HTTP+JSON:** The TypeScript worker (`@forgelens/worker`) reads eligible source and manifest/config blobs directly from the bare Git snapshot (`git cat-file --batch` using `objectSha` from `RepositoryInventoryFile`) and sends bounded HTTP+JSON requests to `services/analyzer`. Untrusted repository files are never checked out to disk.
2. **Graceful Semantic Degradation:** Tree-sitter runs in-process in `services/analyzer` as the guaranteed structural baseline. When the batched Node.js TypeScript Compiler API adapter fails, times out, or exceeds its memory limit, `services/analyzer` retains valid Tree-sitter facts and reports `semanticStatus = "DEGRADED"` with `semanticFailureReason`.
3. **Retain `IndexingStatus.RUNNING`:** `RepositoryIndex` retains `IndexingStatus.RUNNING` in `packages/database/prisma/schema.prisma`, and the existing lease-recovery sweeper (`apps/worker/src/outbox/recovery.ts`) will be extended to recover expired `RUNNING` index leases cleanly.
4. **Atomic Automatic Enqueueing:** `RepositoryIndex` creation and its `OutboxEvent` (`repository.indexing.requested.v1`) will be written atomically inside the `RepositoryInventory` `COMPLETED` transaction.

## 3. Mandatory Architectural Refinements

### 3.1 Separation of Syntax Provenance and Semantic Enrichment

Syntax provenance and semantic enrichment are tracked as two separate, unambiguous fields on every `ExtractedSymbol` and `ExtractedModuleEdge`:

- **`syntaxSource`** (`"TREE_SITTER"`): Identifies which parser discovered the declaration/edge and its source span.
- **`semanticSource`** (`"TS_COMPILER_API"` | `null`): Identifies whether semantic enrichment supplied type/resolution facts for that record (`"TS_COMPILER_API"`) or whether it is syntax-only (`null`).

At the batch/response level, **`semanticStatus`** summarizes compiler enrichment across all eligible TypeScript projects in the request:

- **`FULL`:** Semantic analysis completed successfully for **every** eligible TypeScript project in the request. Requires `semanticFailureReason === null` and `versionInfo.typescriptVersion !== null`. Eligible symbols/edges from those projects carry `semanticSource = "TS_COMPILER_API"`.
- **`DEGRADED`:** Semantic analysis was partially successful or failed completely, such that at least one eligible TypeScript project could not be analyzed completely (e.g., compiler timeout, OOM, or per-project compiler failure). Tree-sitter facts remain valid (`syntaxSource = "TREE_SITTER"`). Requires a non-empty `semanticFailureReason`. In repositories with multiple TypeScript projects, records from succeeded projects may retain `semanticSource = "TS_COMPILER_API"` while records from failed projects carry `semanticSource = null` (mixed `semanticSource` values), and `versionInfo.typescriptVersion` may be populated (partial failure) or `null` (compiler crashed or timed out before reporting its version).
- **`SKIPPED`:** Semantic analysis was intentionally not attempted (e.g., `enableCompilerEnrichment = false` or no eligible TypeScript/JavaScript projects). Requires `semanticFailureReason === null`; `versionInfo.typescriptVersion` is typically `null`.

> **Deferred limitation:** In `v1`, `semanticStatus` is reported at the batch/response level alongside per-record `semanticSource` provenance rather than a dedicated per-`tsconfig`-project status array. If future milestones require per-project status reporting in the API/UI, that structural addition is deferred to Milestone 2.1D/2.1E.

### 3.2 Canonical Source-Coordinate Semantics

All source locations (`startLine`, `startColumn`, `endLine`, `endColumn`) across TypeScript and Python contracts use one canonical coordinate system:

- **Line numbers:** **1-based** (`>= 1`).
- **Column numbers:** **1-based** (`>= 1`), measured in **UTF-16 code units** from the start of the line.
- **Span bounds:** **Start-inclusive, end-exclusive** (`[start, end)`). A non-empty single-line token of 1 UTF-16 code unit at line 1, column 1 has `startLine=1, startColumn=1, endLine=1, endColumn=2`.
- **Normalization rules:**
  - **Tree-sitter:** C/Python Tree-sitter reports 0-based `(row, utf8_byte_col)`. `services/analyzer` must convert the line slice from UTF-8 bytes to UTF-16 code units (`len(line_bytes[:utf8_col].decode("utf-8").encode("utf-16-le")) // 2 + 1`) so supplementary Unicode characters (e.g., `🚀`, 4 UTF-8 bytes / 2 UTF-16 code units) produce exact UTF-16 columns.
  - **TypeScript Compiler API:** `sourceFile.getLineAndCharacterOfPosition(pos)` already uses 0-based lines and 0-based UTF-16 code units; add `+ 1` to both line and character.

### 3.3 Enforceable Parser and Compiler Timeouts & Resource Limits

Every execution boundary enforces explicit, non-bypassable bounds:

- **Worker (`@forgelens/worker`):**
  - `INDEXING_TIMEOUT_MS`: Hard wall-clock abort controller covering the entire indexing job (Git blob reading, HTTP+JSON calls, and batched DB persistence).
  - `INDEXING_BATCH_MAX_FILES` & `INDEXING_BATCH_MAX_BYTES`: Bounds each HTTP+JSON payload sent to `services/analyzer`.
- **Python Analyzer (`services/analyzer`):**
  - `ANALYZER_PARSE_TIMEOUT_MS`: Per-file/per-batch Tree-sitter parse deadline.
  - `ANALYZER_MAX_FILE_BYTES`: Rejects oversized source files before parsing.
  - `ANALYZER_MAX_AST_NODES`: Guards against pathological/deeply nested ASTs exhausting memory.
- **Node TypeScript Compiler Adapter:**
  - `--max-old-space-size`: Explicit V8 heap ceiling on the spawned Node subprocess.
  - `COMPILER_TIMEOUT_MS`: Hard wall-clock deadline; on expiry, Python terminates the Node subprocess (`SIGKILL` / process tree termination), records `semanticStatus = "DEGRADED"`, and returns Tree-sitter facts.
  - Bounded `stdin`/`stdout`/`stderr` frame sizes to prevent IPC buffer exhaustion.

### 3.4 Bounded Source Transfer and Project-Aware Compiler Batching

- **No full-repository checkout:** Only `RepositoryInventoryFile` rows with `included = true` and `category IN ('SOURCE', 'TEST')` (plus `tsconfig*.json` and `package.json` `CONFIG` blobs needed for module resolution) are read via `git cat-file --batch`.
- **Project-aware batching:** Files are grouped by their nearest enclosing `tsconfig*.json` (or a synthetic fallback `CompilerOptions` group when no `tsconfig.json` exists). Each compiler batch contains one coherent `tsconfig` project unit within `INDEXING_BATCH_MAX_FILES` and `INDEXING_BATCH_MAX_BYTES`, avoiding repeated re-parsing of shared `tsconfig` graphs across arbitrary slices.

### 3.5 Canonical Symbol Identity (`symbolId`)

Every extracted symbol has a deterministic **full 64-character lowercase hex SHA-256** `symbolId` (`^[0-9a-f]{64}$`).

**Canonical input serialization:**
`JSON.stringify(["v1", normalizedFilePath, scopePath, kind, canonicalName, overloadIndex])` encoded as UTF-8 and hashed with SHA-256:

1. **`normalizedFilePath`:** Repository-relative POSIX path (forward slashes, no leading `/`, no `.` or `..` segments).
2. **`scopePath`:** Ordered array of enclosing lexical scope tokens (e.g., `["CLASS:UserService#0", "BLOCK#1"]`). Separate sibling blocks or scopes with identical local names receive distinct `scopePath` entries so duplicate local names never collide.
3. **`kind`:** `SymbolKind` (`FUNCTION`, `CLASS`, `METHOD`, etc.).
4. **`canonicalName`:** Declared identifier, or `"<anonymous>"` for anonymous declarations.
5. **`overloadIndex`:** Deterministic 0-based integer ordering declarations that share `(normalizedFilePath, scopePath, kind, canonicalName)` (e.g., TypeScript function/method overloads or multiple anonymous declarations in the same scope) by AST source order.

**Stability guarantee:** Because `startLine`, `startColumn`, `endLine`, and `endColumn` are excluded from the canonical hash input, inserting unrelated lines or comments above a declaration preserves its `symbolId`.

### 3.6 Conservative, Evidence-Backed Module Resolution

- **Syntax vs. resolution separation:** Every import, re-export, dynamic `import()`, or CommonJS `require()` records its `rawSpecifier` syntactically.
- **Explicit `resolutionStatus`:**
  - `RESOLVED_INTERNAL`: Resolved by the TypeScript Compiler API to a verified file path present in the immutable `RepositoryInventoryFile` set.
  - `EXTERNAL_PACKAGE`: Non-relative bare specifier (e.g., third-party package) where `node_modules` is excluded.
  - `UNRESOLVED`: Relative or aliased specifier that could not be resolved within the virtual project.
  - `DYNAMIC_EXPRESSION`: Non-literal dynamic `import(expr)` or `require(expr)`.
  - `NOT_APPLICABLE`: Local export declaration without a module specifier.
- **Strict invariant:** `resolvedTargetPath` MUST be `null` whenever `resolutionStatus !== "RESOLVED_INTERNAL"`. ForgeLens never guesses `resolvedTargetPath` from raw strings.

### 3.7 Operational Analyzer Versioning & Index Identity Policy

Recording component versions in response metadata alone is insufficient if `RepositoryIndex` keys uniqueness only by `(revisionId, analyzerVersion)` and reuses an index produced by incompatible underlying grammars or compiler versions.

**Operational invariant:**

1. `AnalyzerVersionInfo` tracks `contractVersion`, `analyzerVersion`, `normalizationVersion`, `treeSitterVersion`, `tsGrammarVersion`, `jsGrammarVersion`, `typescriptVersion`, and `effectiveVersionHash` (a deterministic SHA-256 digest of the component version tuple).
2. Future indexing workers MUST persist/verify `effectiveAnalyzerVersion` (combining `analyzerVersion` + component fingerprint, or failing startup/refusing cache reuse if the running analyzer's component versions differ from the `analyzerVersion` lock).
3. Any output-affecting change (wire schema, `symbolId` hash, normalization, Tree-sitter/grammar version, or TypeScript compiler version) **must** change the effective `analyzerVersion` used as the `RepositoryIndex` key (`(revisionId, analyzerVersion)`), guaranteeing incompatible indexes are never silently reused.

| Change Type                                              | Bump Level                                                     | Re-Index Required?              | Examples                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------- |
| Breaking wire schema or `symbolId` change                | `contractVersion` (`v1` -> `v2`) + `analyzerVersion` **MAJOR** | Yes                             | Removing/renaming required fields, changing `symbolId` canonical tuple.            |
| Normalization, extraction, grammar, or TS version change | `analyzerVersion` **MINOR** (and `normalizationVersion`)       | Yes (new `RepositoryIndex` row) | New `SymbolKind`, changed `overloadIndex`, upgraded grammar or TypeScript version. |
| Bugfix/perf optimization preserving identical facts      | `analyzerVersion` **PATCH**                                    | Optional                        | Memory tuning, logging improvements without altering extracted facts.              |

### 3.8 Tree-sitter Parser Isolation & Execution Decisions (Milestone 2.1B)

1. **One subprocess per analysis request (Stage 2.1B-3):** Initial implementation spawns one fresh parser subprocess per HTTP analysis request rather than a long-lived pooled parser, avoiding cross-request state or native memory leaks.
2. **Bounded concurrency:** Only **one** parser subprocess runs concurrently by default.
3. **Hard parent-enforced deadline (Stage 2.1B-3):** The FastAPI parent process enforces the hard request wall-clock deadline and terminates (`SIGKILL` / `TerminateProcess`) the entire parser subprocess on expiry.
4. **Cooperative Tree-sitter cancellation (Stage 2.1B-1):** `tree-sitter`'s `progress_callback` (with a chunked read callback) provides cooperative per-file deadline checks only; it cannot interrupt stuck native code between checkpoints and is never a substitute for the parent subprocess kill watchdog.
5. **Bounded payloads and IPC:** Request payloads, `stdout`, and `stderr` between parent and parser subprocess must be strictly bounded.
6. **Memory limits across environments:** On Windows development hosts, Python-level `ResourceBudget` bounds (`max_file_bytes`, `max_ast_nodes`, `max_ast_depth`) are **not** hard OS memory limits (`resource.setrlimit` is unavailable on Windows). Production Linux deployments **must** enforce OS/container cgroup CPU and memory limits.
7. **Effective version identity:** Installed `tree-sitter`, `tree-sitter-typescript`, and `tree-sitter-javascript` runtime/grammar versions are read dynamically from package metadata and included in `AnalyzerVersionInfo.effectiveVersionHash`.
8. **Zero code execution:** Tree-sitter parses raw UTF-8 bytes into CSTs only; repository code is never executed.

### 3.9 Security Boundary Honest Accounting (Implemented vs. External Requirements)

Subprocess separation alone is **not** a complete OS security sandbox against a compromised native parser process. Controls are explicitly divided as follows:

| Security Layer                        | Implemented in Analyzer (`2.1B-3`)                                                                                                  | Windows Dev Limitation                                                                                              | Production Linux Deployment Requirement                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **1. Process separation**             | One fresh subprocess per request (`SubprocessAnalyzerHost`), `max_concurrency=1`, hard timeout + `CancelledError` termination/kill. | Same OS user identity and privileges as parent process.                                                             | Run analyzer container as unprivileged non-root UID with `no-new-privileges` and seccomp profile.                |
| **2. Environment sanitization**       | `build_sanitized_env()` strips `DATABASE_URL`, `REDIS_URL`, `GITHUB_TOKEN`, `OPENAI_API_KEY`, and host secrets.                     | Minimal OS vars (`PATH`, `TEMP`, etc.) remain visible.                                                              | Keep secrets out of analyzer container environment entirely.                                                     |
| **3. Filesystem isolation**           | Per-request `TemporaryDirectory` as `cwd`; no repo checkout; `PYTHONPATH` scoped to `services/analyzer/src`.                        | Child can still read host files accessible to the parent OS user; `TemporaryDirectory` is **not** a chroot/sandbox. | Mount root filesystem read-only (`readOnlyRootFilesystem: true`), mount empty `tmpfs` `/tmp`, drop capabilities. |
| **4. Network isolation**              | Analyzer makes zero outbound network calls; no DB/Redis clients installed.                                                          | OS does **not** block outbound sockets from child on Windows.                                                       | Enforce container/pod network policy blocking all egress (`egress: []`) and separate network namespace.          |
| **5. CPU & memory limits**            | Pre-spawn HTTP body, file count, per-file byte, aggregate byte, AST node/depth, and incremental stdout/stderr caps.                 | `resource.setrlimit` is unavailable on Windows; no hard OS RSS cap in local dev.                                    | Enforce container/cgroup `memory` and `cpu` hard limits (OOM-kill + CFS quota).                                  |
| **6. Container / cgroup enforcement** | Documented operational boundary; not enforced by application Python code.                                                           | Not available in native Windows Python processes.                                                                   | Required before untrusted multi-tenant production exposure.                                                      |

### 3.9 Security Boundary Honest Accounting (Implemented vs. External Requirements)

Subprocess separation alone is **not** a complete OS security sandbox against a compromised native parser process. Controls are explicitly divided as follows:

| Security Layer                        | Implemented in Analyzer (`2.1B-3`)                                                                                                  | Windows Dev Limitation                                                                                              | Production Linux Deployment Requirement                                                                          |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **1. Process separation**             | One fresh subprocess per request (`SubprocessAnalyzerHost`), `max_concurrency=1`, hard timeout + `CancelledError` termination/kill. | Same OS user identity and privileges as parent process.                                                             | Run analyzer container as unprivileged non-root UID with `no-new-privileges` and seccomp profile.                |
| **2. Environment sanitization**       | `build_sanitized_env()` strips `DATABASE_URL`, `REDIS_URL`, `GITHUB_TOKEN`, `OPENAI_API_KEY`, and host secrets.                     | Minimal OS vars (`PATH`, `TEMP`, etc.) remain visible.                                                              | Keep secrets out of analyzer container environment entirely.                                                     |
| **3. Filesystem isolation**           | Per-request `TemporaryDirectory` as `cwd`; no repo checkout; `PYTHONPATH` scoped to `services/analyzer/src`.                        | Child can still read host files accessible to the parent OS user; `TemporaryDirectory` is **not** a chroot/sandbox. | Mount root filesystem read-only (`readOnlyRootFilesystem: true`), mount empty `tmpfs` `/tmp`, drop capabilities. |
| **4. Network isolation**              | Analyzer makes zero outbound network calls; no DB/Redis clients installed.                                                          | OS does **not** block outbound sockets from child on Windows.                                                       | Enforce container/pod network policy blocking all egress (`egress: []`) and separate network namespace.          |
| **5. CPU & memory limits**            | Pre-spawn HTTP body, file count, per-file byte, aggregate byte, AST node/depth, and incremental stdout/stderr caps.                 | `resource.setrlimit` is unavailable on Windows; no hard OS RSS cap in local dev.                                    | Enforce container/cgroup `memory` and `cpu` hard limits (OOM-kill + CFS quota).                                  |
| **6. Container / cgroup enforcement** | Documented operational boundary; not enforced by application Python code.                                                           | Not available in native Windows Python processes.                                                                   | Required before untrusted multi-tenant production exposure.                                                      |
