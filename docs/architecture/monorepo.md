# Monorepo Structure

ForgeLens uses **pnpm workspaces** and **Turborepo** for TypeScript/Node.js packages, alongside a dedicated Python service managed by **uv**.

## Directory Structure

```text
ForgeLens/
├── apps/
│   ├── web/            # React + TypeScript + Vite + Tailwind + shadcn/ui
│   ├── api/            # Fastify modular monolith API
│   └── worker/         # BullMQ background worker
├── services/
│   └── analyzer/       # Python FastAPI deterministic analysis service
├── packages/
│   ├── contracts/      # Shared Zod schemas & cross-language API contracts
│   ├── database/       # Prisma ORM schema, migrations & health helpers
│   ├── config/         # Zod-validated environment configuration loaders
│   └── logger/         # Pino structured JSON logger factory
├── infrastructure/
│   └── docker/         # Local infrastructure notes and Docker helpers
├── docs/
│   ├── architecture/   # System & monorepo architecture docs
│   ├── decisions/      # Architecture Decision Records (ADRs)
│   ├── development/    # Local setup & developer workflows
│   └── security/       # Security baseline & isolation requirements
├── .github/workflows/  # CI quality gates
├── docker-compose.yml  # Local PostgreSQL & Redis
├── pnpm-workspace.yaml
├── turbo.json
└── package.json
```

## Workspace Ownership & Dependency Direction

- **`apps/*`** may depend on **`packages/*`**, never on each other directly.
- **`packages/*`** may depend on other **`packages/*`** only in a strict DAG (e.g., `database` and `contracts` are leaf packages; `config` and `logger` are leaf packages).
- **`services/analyzer`** is independent of Node.js `node_modules` and communicates with `apps/api` and `apps/worker` strictly over versioned HTTP+JSON contracts.

## Rules for Adding New Packages

1. Do not create empty placeholder packages for future features.
2. Only extract a new package under `packages/` when at least two workspace apps share a concrete need (or when isolating a clear boundary like `@forgelens/database`).
3. New packages must extend `tsconfig.base.json`, expose `build`, `lint`, `typecheck`, and `test` scripts, and be registered in `pnpm-workspace.yaml` via `packages/*`.
