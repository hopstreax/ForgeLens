# System Overview

## Product Architecture

ForgeLens investigates software failures in unfamiliar JavaScript and TypeScript repositories. It separates **deterministic fact extraction** (AST parsing, symbol resolution, stack-trace mapping, and controlled test verification) from **AI-assisted interpretation and hypothesis generation**.

## Runtime Components

| Component           | Runtime                | Responsibility                                                          |
| ------------------- | ---------------------- | ----------------------------------------------------------------------- |
| `apps/web`          | Browser (React + Vite) | Investigation UI, evidence inspection, and workflow controls            |
| `apps/api`          | Node.js (Fastify)      | Modular monolith HTTP API, validation, persistence orchestration        |
| `apps/worker`       | Node.js (BullMQ)       | Asynchronous job execution, retries, and background orchestration       |
| `services/analyzer` | Python (FastAPI)       | Deterministic repository parsing and static/semantic fact extraction    |
| PostgreSQL          | Container / Managed    | Primary source of truth for application state and investigation records |
| Redis               | Container / Managed    | BullMQ queue transport and background job coordination                  |

## Responsibility Boundaries

1. **TypeScript Modular Monolith (`apps/api`, `apps/worker`)**: Owns domain state, API contracts, job scheduling, and PostgreSQL persistence via `@forgelens/database`.
2. **Python Analyzer (`services/analyzer`)**: Stateless internal service exposing versioned endpoints (`/internal/v1/...`). It **does not** own application database persistence or connect directly to PostgreSQL.
3. **PostgreSQL**: Application source of truth. Every repository analysis will be pinned to an immutable Git commit SHA.
4. **Redis**: Used exclusively for BullMQ job coordination, not as a primary data store.

## Data Flow (Milestone 0 Baseline & Planned Extension)

```text
Browser (apps/web)
   │  REST (JSON) over /api/v1
   ▼
Fastify API (apps/api) ────► PostgreSQL (@forgelens/database)
   │
   │  Enqueue job via Redis
   ▼
BullMQ Worker (apps/worker)
   │
   │  HTTP+JSON (/internal/v1/...)
   ▼
Python Analyzer (services/analyzer)
   ├── Tree-sitter (in-process AST)
   └── Batched Node.js TS Compiler API Adapter (stdio)
```

## Application Module Boundaries

Inside `apps/api`, domain features (investigations, repositories, evidence) will be organized as isolated modules under `/api/v1`, communicating through explicit TypeScript interfaces and sharing `@forgelens/database` and `@forgelens/contracts`.

## Python Analyzer Integration

`services/analyzer` exposes `/internal/v1/health` in Milestone 0. In Milestone 1+, `apps/worker` will call `/internal/v1/...` endpoints over HTTP+JSON with payloads validated by `@forgelens/contracts` (Zod) on the TypeScript side and Pydantic v2 on the Python side.

## Future Verification Execution Boundary

Any future step that executes untrusted repository code or test suites will run inside **disposable, network-restricted execution workers** isolated from the API, primary database, and host credentials. No arbitrary repository execution exists in Milestone 0.
