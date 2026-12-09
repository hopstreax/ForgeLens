# ADR 0004: Python Analyzer Service

- **Status:** Approved

## Context

Deterministic repository analysis relies on Tree-sitter bindings, parsing pipelines, and future structured analysis tooling where Python has a mature ecosystem.

## Decision

Deploy `services/analyzer` as a **separately deployed internal Python (FastAPI + Pydantic) service** communicating with the TypeScript monolith over versioned HTTP+JSON (`/internal/v1/...`). `services/analyzer` does not own application database persistence.

## Alternatives Considered

- **Running all analysis in Node.js:** Not adopted; Python provides a strong ecosystem for AST/parsing pipelines and future ML/LLM orchestration helpers while keeping analysis stateless.

## Consequences

- **Positive:** Clear runtime boundary between stateful TypeScript monolith and stateless deterministic analyzer.
- **Negative / Trade-off:** Requires cross-language schema discipline between Zod (`@forgelens/contracts`) and Pydantic (`services/analyzer`), which will be enforced via shared golden fixtures in CI.
