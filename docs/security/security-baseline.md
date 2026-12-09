# Security Baseline

## Threat Model Premise: Repositories Are Untrusted Input

Every repository inspected by ForgeLens must be treated as **untrusted, potentially adversarial input**. Source files, `package.json` scripts, `tsconfig.json` plugins, and test suites can contain malicious code, path-traversal payloads, or prompt-injection strings.

## Milestone 0 Guarantees

- **No arbitrary repository execution**: Milestone 0 contains no repository cloning, dependency installation, or test execution.
- **No credentials inside analyzed repositories**: Analyzed checkouts must never contain ForgeLens secrets, API keys, database credentials, or host environment variables.
- **Strict input validation**: All API boundaries validate incoming payloads using Zod (`@forgelens/contracts`) and Pydantic (`services/analyzer`).

## Future Execution Isolation Requirements (Milestone 1+)

1. **Static/Semantic Analysis**: Tree-sitter runs in-process without executing target code. The batched TypeScript Compiler API adapter must run with `tsc` type-checking/language-service APIs only—never executing `package.json` lifecycle scripts or untrusted compiler plugins without sandboxing.
2. **Test Verification**: Running repository tests requires **disposable, restricted execution workers** (containerized or microVM-isolated) with:
   - Read-only root filesystem where possible and ephemeral workspace mounts.
   - Egress network disabled by default.
   - Strict CPU, memory, and wall-clock timeouts.
   - Zero access to host secrets, PostgreSQL, or Redis.

## Secret Management Principles

- Store only placeholder values in `.env.example`.
- Never commit `.env` files or real tokens.
- Redact sensitive headers (`authorization`, `cookie`) and fields (`password`, `token`) in structured Pino logs (`@forgelens/logger`).

## Dependency & Input Validation

- Pin package manager version (`pnpm@11.10.0`) and use lockfiles (`pnpm-lock.yaml`, `uv.lock`) for reproducible builds.
- Enforce strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`) and Python (`mypy --strict`) to eliminate unsafe type coercions.
