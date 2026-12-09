# Repository Domain Model and Contracts

## Overview

ForgeLens anchors all deterministic analysis and failure investigations to **immutable Git commit snapshots** (see [ADR 0007](../decisions/0007-commit-pinned-analysis.md)). Mutable branch names (such as `main`) are resolved to a 40-character lowercase hexadecimal commit SHA before snapshot or indexing work is recorded.

This document defines the Milestone 1.1 domain model, state machine, idempotency guarantees, and ownership boundaries. Git cloning, snapshot storage, and AST/symbol indexing are intentionally deferred to later Milestone 1 tasks.

## Entity Relationships

```text
Repository (1) ────< (N) RepositoryRevision (1) ────< (N) RepositoryIndex
```

1. **`Repository` (`repositories`)**
   - Represents a registered Git repository tracked by ForgeLens.
   - Uniquely identified by `id` (UUID), `canonicalUrl`, and `(provider, owner, name)`.
   - Tracks `defaultBranch` (nullable if unknown) and `status` (`ACTIVE`, `ARCHIVED`, `ERROR`).
   - Deleting a `Repository` cascades to its `RepositoryRevision` and `RepositoryIndex` records.
   - User/organization ownership is deferred until authentication/OAuth is introduced.

2. **`RepositoryRevision` (`repository_revisions`)**
   - Represents a specific, immutable Git commit belonging to a `Repository`.
   - Uniquely constrained by `(repositoryId, commitSha)` where `commitSha` is a 40-character lowercase hex SHA-1 (`VARCHAR(40)`).
   - Preserves `requestedRef` (e.g., `main`, `refs/tags/v1.0.0`, or a raw SHA) for auditability alongside commit metadata (`commitMessage`, `authorName`, `authorEmail`, `committedAt`).
   - Tracks ingestion snapshot lifecycle via `snapshotStatus`, `snapshotError`, `attemptCount`, `lastAttemptAt`, and `completedAt`.

3. **`RepositoryIndex` (`repository_indexes`)**
   - Represents deterministic indexing metadata for a `(revisionId, analyzerVersion)` pair.
   - Uniquely constrained by `(revisionId, analyzerVersion)` and `idempotencyKey` (`${revisionId}:${analyzerVersion}`).
   - Tracks `status` (`PENDING`, `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`), error metadata (`errorCode`, `errorMessage`), and timing (`startedAt`, `completedAt`).
   - **No source code contents or symbol/AST tables** are stored in PostgreSQL in this milestone.

## Ingestion State Machine

`RepositoryRevision.snapshotStatus` uses an explicit, constrained state machine (`IngestionStatus`):

```text
PENDING ──► QUEUED ──► FETCHING ──► SNAPSHOTTING ──► COMPLETED (terminal)
   │          │           │              │
   ├──────────┴───────────┴──────────────┴──► FAILED ──► QUEUED (retry)
   │          │           │              │
   └──────────┴───────────┴──────────────┴──► CANCELLED (terminal)
```

### Allowed Transitions

| From           | Allowed Next States                   | Notes                                                                                  |
| -------------- | ------------------------------------- | -------------------------------------------------------------------------------------- |
| `PENDING`      | `QUEUED`, `FAILED`, `CANCELLED`       | Initial state when a revision record is created.                                       |
| `QUEUED`       | `FETCHING`, `FAILED`, `CANCELLED`     | Enqueued in BullMQ; worker has not yet started fetching.                               |
| `FETCHING`     | `SNAPSHOTTING`, `FAILED`, `CANCELLED` | Worker is resolving/fetching the commit from the remote.                               |
| `SNAPSHOTTING` | `COMPLETED`, `FAILED`, `CANCELLED`    | Worker is materializing the immutable commit snapshot.                                 |
| `FAILED`       | `QUEUED`                              | **Retry transition.** Increments `attemptCount` without creating a duplicate revision. |
| `COMPLETED`    | _(none — terminal)_                   | Immutable snapshot is ready.                                                           |
| `CANCELLED`    | _(none — terminal)_                   | Ingestion was cancelled; no further transitions permitted.                             |

Arbitrary state jumps (such as `PENDING -> COMPLETED`, `COMPLETED -> FAILED`, or `CANCELLED -> QUEUED`) are rejected by `canTransitionIngestionStatus` and `assertIngestionTransition` in `@forgelens/contracts`.

## Idempotency & Retry Strategy

- **Revision Uniqueness:** `@@unique([repositoryId, commitSha])` guarantees that at most one `RepositoryRevision` row exists for any `(repositoryId, commitSha)` pair.
- **Idempotent Ingestion Requests:** Submitting an ingestion request for an existing `(repositoryId, commitSha)`:
  - If `snapshotStatus` is `COMPLETED`, `QUEUED`, `FETCHING`, or `SNAPSHOTTING`, the existing revision is returned without creating a duplicate job or row.
  - If `snapshotStatus` is `FAILED`, retrying transitions the existing record from `FAILED -> QUEUED`, clears `snapshotError`, and increments `attemptCount`.
  - If `snapshotStatus` is `CANCELLED`, it is terminal; re-ingesting requires an explicit new policy or manual intervention (never silent mutation of a cancelled record).
- **Index Idempotency:** `RepositoryIndex` uses `@@unique([revisionId, analyzerVersion])` and `idempotencyKey` (`${revisionId}:${analyzerVersion}`) so re-running or upgrading the analyzer version is deterministic and isolated per version.

## Database Ownership & Architecture Boundaries

- **PostgreSQL (`@forgelens/database`)**: Single source of truth for `Repository`, `RepositoryRevision`, and `RepositoryIndex` state.
- **TypeScript Modular Monolith (`apps/api`, `apps/worker`)**: Owns all writes to PostgreSQL and enforces contract validation via `@forgelens/contracts` (`REPOSITORY_CONTRACT_VERSION = 'v1'`).
- **Redis + BullMQ**: Coordinates asynchronous job dispatch (`QUEUED -> FETCHING -> SNAPSHOTTING`) and retries; never acts as primary state storage.
- **Python Analyzer (`services/analyzer`)**: Stateless internal HTTP+JSON service (`/internal/v1/...`); does not connect directly to PostgreSQL.

## Important Invariants

1. Every `RepositoryRevision` must have a valid 40-character lowercase hexadecimal `commitSha`.
2. `(repositoryId, commitSha)` is immutable and unique—commits are never overwritten in place.
3. Terminal states (`COMPLETED`, `CANCELLED`) cannot transition to any other state.
4. Whole repository source code is never stored in PostgreSQL.

## Deferred Responsibilities

The following are intentionally out of scope for Milestone 1.1:

- Actual Git `clone` / `fetch` and workspace snapshot storage.
- Tree-sitter AST parsing and TypeScript Compiler API symbol indexing.
- GitHub OAuth, private repository credentials, multi-tenancy, and billing.
- Vector or graph database infrastructure.
