# ForgeLens

**From a bug report to an evidence-backed engineering investigation.**

ForgeLens is a developer tool for investigating software failures in unfamiliar JavaScript and TypeScript repositories. Its initial workflows focus on **failed test investigation** and **bug report investigation**.

> **Core Engineering Principle:** Deterministic analysis establishes facts. AI assists interpretation and hypothesis generation.

## Architecture Overview

- **Frontend (`apps/web`)**: React, TypeScript, Vite, Tailwind CSS, shadcn/ui conventions.
- **API (`apps/api`)**: Node.js, TypeScript, Fastify modular monolith.
- **Worker (`apps/worker`)**: BullMQ + Redis background job processor.
- **Analyzer (`services/analyzer`)**: Python, FastAPI, Pydantic (future Tree-sitter + batched TypeScript Compiler API adapter).
- **Shared Packages (`packages/*`)**:
  - `@forgelens/contracts`: Zod schemas & cross-language API boundaries.
  - `@forgelens/database`: Prisma ORM + PostgreSQL access.
  - `@forgelens/config`: Zod-validated environment configuration.
  - `@forgelens/logger`: Pino structured JSON logging.

## Prerequisites

- **Node.js** `>= 22.0.0` (verified on `v24.14.0`)
- **pnpm** `11.10.0` (pinned via `packageManager`)
- **Python** `>= 3.12` (verified on `3.14.2`)
- **uv** `>= 0.11`
- **Docker** & **Docker Compose** (for local PostgreSQL and Redis)

## Quick Start

```bash
# 1. Install JS/TS workspace dependencies
pnpm install

# 2. Install Python analyzer dependencies
uv --directory services/analyzer sync

# 3. Configure local environment
cp .env.example .env

# 4. Start PostgreSQL and Redis
pnpm infra:up

# 5. Generate Prisma client and push initial schema
pnpm db:generate
pnpm db:push

# 6. Run services (in separate terminals)
pnpm dev:api
pnpm dev:worker
pnpm dev:web
pnpm dev:analyzer
```

## Quality Gates

```bash
pnpm lint          # ESLint across JS/TS workspaces
pnpm format:check  # Prettier formatting check
pnpm typecheck     # Strict TypeScript checks
pnpm test          # Vitest unit tests
pnpm build         # Full workspace build
pnpm lint:py       # Ruff lint check
pnpm format:py     # Ruff format check
pnpm typecheck:py  # Strict mypy check
pnpm test:py       # Pytest suite
```

## Documentation

- [System Overview](docs/architecture/system-overview.md)
- [Monorepo Structure](docs/architecture/monorepo.md)
- [Local Development Setup](docs/development/local-setup.md)
- [Security Baseline](docs/security/security-baseline.md)
- [Architecture Decision Records](docs/decisions/README.md)
