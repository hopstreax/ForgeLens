# ADR 0006: Prisma as TypeScript Database ORM

- **Status:** Approved

## Context

The TypeScript modular monolith (`apps/api`, `apps/worker`) needs type-safe PostgreSQL queries, declarative schema management, and reproducible migrations.

## Decision

Use **Prisma ORM** (`@forgelens/database`) as the database access layer for TypeScript applications.

## Alternatives Considered

- **Raw SQL / Query Builders:** Not adopted as the primary layer; Prisma provides generated TypeScript types directly from `schema.prisma` and standardized migrations.

## Consequences

- **Positive:** Compile-time type safety for database operations and clean migration history.
- **Negative / Trade-off:** Requires running `prisma generate` during build/setup; complex analytical queries later may still use `prisma.$queryRaw` where appropriate.
