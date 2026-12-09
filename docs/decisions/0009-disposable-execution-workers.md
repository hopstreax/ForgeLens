# ADR 0009: Disposable Restricted Execution Workers

- **Status:** Approved Principle (Concrete sandbox runtime selection pending security review in Milestone 1+)

## Context

Future milestones will verify reproduction hypotheses by executing tests in unfamiliar, untrusted repositories. Running untrusted code inside `apps/api`, `apps/worker`, or `services/analyzer` would expose host credentials, PostgreSQL, and Redis.

## Decision

All repository test execution and untrusted code execution must occur inside **disposable, network-restricted execution workers** isolated from the core application plane.

## Alternatives Considered

- **Executing tests directly in `apps/worker`:** Rejected due to unacceptable security and blast-radius risk.

## Consequences

- **Positive:** Strong isolation between untrusted repository execution and ForgeLens infrastructure/secrets.
- **Negative / Trade-off:** Requires designing and security-reviewing a dedicated sandbox runner boundary (container/microVM technology choice to be validated before implementation).
