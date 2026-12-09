# ADR 0005: Tree-sitter Plus Batched TypeScript Compiler API

- **Status:** Approved

## Context

ForgeLens initially targets JavaScript and TypeScript repositories. Tree-sitter provides fast, safe syntactic AST parsing, but cannot resolve cross-file TypeScript types, interfaces, or module resolution on its own.

## Decision

Combine **Tree-sitter** (in-process in Python) for syntactic AST extraction with a **batched Node.js TypeScript Compiler API adapter** invoked per analysis project/job rather than spawning a Node.js process per file.

## Alternatives Considered

- **Tree-sitter alone:** Insufficient for semantic type resolution in TypeScript.
- **Spawning `tsc` or Node.js per file:** Rejected due to prohibitive process startup and memory overhead.

## Consequences

- **Positive:** Deterministic syntactic and semantic facts with bounded process overhead.
- **Negative / Trade-off:** Requires maintaining an explicit stdio/IPC protocol between Python and the batched Node.js adapter (design validation pending Milestone 1 implementation).
