# ADR 0007: Commit-Pinned Repository Analysis

- **Status:** Approved

## Context

Software failures and test results are only reproducible against an exact snapshot of the codebase. Mutable branch names (e.g., `main`) shift over time and invalidate file paths, line numbers, and symbol references.

## Decision

Every repository analysis and investigation in ForgeLens will be anchored to an **immutable Git commit SHA**.

## Alternatives Considered

- **Branch-head tracking without commit pinning:** Rejected; breaks evidence traceability when new commits land during or after an investigation.

## Consequences

- **Positive:** Deterministic, auditable evidence where every file path and line span maps to an immutable commit.
- **Negative / Trade-off:** Ingestion workflows must resolve branch/PR references to a specific commit SHA before queuing analysis.
