# ADR 0008: REST API with Polling Initially

- **Status:** Approved (Re-evaluate streaming/WebSockets in later milestones if UX requires it)

## Context

Investigations run asynchronously in `apps/worker`. The frontend (`apps/web`) needs to display investigation progress and results reliably without premature real-time infrastructure complexity.

## Decision

Expose a **REST API (`/api/v1`) with client polling** for job and investigation status in the initial milestones.

## Alternatives Considered

- **WebSockets / Server-Sent Events (SSE) from day one:** Deferred; adds connection state and proxy/load-balancer complexity not yet needed for Milestone 0–1.

## Consequences

- **Positive:** Stateless HTTP endpoints, straightforward caching, simple testing and debugging.
- **Negative / Trade-off:** Slight latency between worker state transitions and UI updates depending on polling interval.
