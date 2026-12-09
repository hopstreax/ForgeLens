# ADR 0003: Redis and BullMQ for Background Processing

- **Status:** Approved

## Context

Repository analysis and failure investigation are asynchronous workloads that outlive HTTP request timeouts and require retries, backoff, and worker concurrency control.

## Decision

Use **Redis** and **BullMQ** in `apps/worker` for background job coordination.

## Alternatives Considered

- **Database-backed job polling:** Not adopted; BullMQ provides built-in Redis-backed retries, stalled-job recovery, and rate/concurrency controls out of the box.

## Consequences

- **Positive:** Clean separation between API request handling and long-running background jobs; idempotent, retryable job design.
- **Negative / Trade-off:** Adds Redis as a required backing service in local development and production.
