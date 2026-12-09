# Local Development Setup

## Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `11.10.0` (pinned in root `package.json`)
- **Python** `>= 3.12`
- **uv** `>= 0.11`
- **Docker** and **Docker Compose**

## Installation

```bash
# Install JavaScript/TypeScript workspace dependencies
pnpm install

# Install Python analyzer dependencies
uv --directory services/analyzer sync
```

## Environment Configuration

Copy `.env.example` to `.env` at the repository root:

```bash
cp .env.example .env
```

Never commit `.env` to version control.

## Infrastructure Startup

Start PostgreSQL 16 and Redis 7 using Docker Compose:

```bash
pnpm infra:up
```

Verify both containers report `(healthy)` via `docker ps`. To stop them:

```bash
pnpm infra:down
```

## Database Setup

Generate the Prisma client and push the initial schema to local PostgreSQL:

```bash
pnpm db:generate
pnpm db:push
```

For migration-based workflows in later milestones, use `pnpm db:migrate`.

## Starting Individual Services

Run each service in its own terminal from the repository root:

```bash
# Web UI (http://localhost:5173)
pnpm dev:web

# Fastify API (http://localhost:3001)
pnpm dev:api

# BullMQ Worker (health on http://localhost:3002/health)
pnpm dev:worker

# Python Analyzer (http://localhost:8000/internal/v1/health)
pnpm dev:analyzer
```

## Running Tests & Quality Checks

```bash
# TypeScript & Node.js
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build

# Python Analyzer
pnpm lint:py
pnpm format:py
pnpm typecheck:py
pnpm test:py
```

## Troubleshooting

- **API `/ready` returns 503**: Ensure PostgreSQL is running (`pnpm infra:up`), `.env` has a valid `DATABASE_URL`, and `pnpm db:push` succeeded.
- **Worker fails to connect to Redis**: Verify Redis is running on `REDIS_URL` (`redis://localhost:6379` by default).
- **Prisma client missing**: Run `pnpm db:generate` before building or running `apps/api`.
