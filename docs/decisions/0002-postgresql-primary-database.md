# ADR 0002: PostgreSQL as Primary Database

- **Status:** Approved

## Context

ForgeLens manages structured investigation records, commit-pinned repository metadata, evidence links, and job status. It needs ACID transactions, relational integrity, and reliable local/CI parity.

## Decision

Use **PostgreSQL** (v16 in local Docker Compose) as the single primary application database and source of truth.

## Alternatives Considered

- **Graph or Vector Databases:** Explicitly avoided at this stage; no demonstrated requirement justifies adding separate graph or vector stores alongside relational storage.

## Consequences

- **Positive:** Strong consistency, mature ecosystem, single operational database to back up and migrate.
- **Negative / Trade-off:** If specialized full-text or vector search is needed later, it must be justified empirically before adding new infrastructure.
