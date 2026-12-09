# ADR 0001: Modular Monolith for TypeScript Application

- **Status:** Approved

## Context

ForgeLens requires an HTTP API, background job orchestration, and shared domain contracts. Early-stage engineering teams face significant operational overhead if they split domain boundaries into independent microservices before workflows stabilize.

## Decision

Implement the TypeScript application backend (`apps/api` and `apps/worker`) as a **modular monolith** backed by shared workspace packages (`@forgelens/contracts`, `@forgelens/database`, `@forgelens/config`, `@forgelens/logger`).

## Alternatives Considered

- **Distributed Microservices:** Not adopted; introduces network serialization, distributed tracing, and deployment complexity without demonstrated scale need.

## Consequences

- **Positive:** Single primary database ownership, strong compile-time type safety across modules, simple local development.
- **Negative / Trade-off:** Requires discipline to keep internal module boundaries clean under `/api/v1` so modules do not become tightly coupled.
