import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_INGESTION_TRANSITIONS,
  assertIngestionTransition,
  canRetryIngestion,
  canTransitionIngestionStatus,
  CreateRepositoryRequestSchema,
  IngestionRequestSchema,
  IngestionStatusResponseSchema,
  IngestionStatusSchema,
  isTerminalIngestionStatus,
  REPOSITORY_CONTRACT_VERSION,
  RepositoryListResponseSchema,
  RepositoryResponseSchema,
  RevisionResponseSchema,
} from './repository.js';

const fixturesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../fixtures/repository');

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(resolve(fixturesDir, name), 'utf8')) as unknown;
}

describe('repository contracts', () => {
  it('validates a valid CreateRepositoryRequest', () => {
    const payload = {
      canonicalUrl: 'https://github.com/forgelens/core',
      provider: 'GITHUB' as const,
      owner: 'forgelens',
      name: 'core',
      defaultBranch: 'main',
    };
    expect(CreateRepositoryRequestSchema.parse(payload)).toEqual(payload);
  });

  it('rejects CreateRepositoryRequest missing required fields or using invalid URL', () => {
    expect(CreateRepositoryRequestSchema.safeParse({}).success).toBe(false);
    expect(
      CreateRepositoryRequestSchema.safeParse({
        canonicalUrl: 'ssh://git@github.com/forgelens/core.git',
        provider: 'GITHUB',
        owner: 'forgelens',
        name: 'core',
      }).success,
    ).toBe(false);
    expect(
      CreateRepositoryRequestSchema.safeParse({
        canonicalUrl: 'https://github.com/forgelens/core',
        provider: 'GITHUB',
        owner: '   ',
        name: 'core',
      }).success,
    ).toBe(false);
  });

  it('validates commit SHA format strictly in IngestionRequest', () => {
    const validSha = '0123456789abcdef0123456789abcdef01234567';
    expect(
      IngestionRequestSchema.parse({
        commitSha: validSha,
        requestedRef: 'main',
      }),
    ).toEqual({
      commitSha: validSha,
      requestedRef: 'main',
    });

    // Too short, uppercase, non-hex, empty ref
    expect(
      IngestionRequestSchema.safeParse({ commitSha: 'abc123', requestedRef: 'main' }).success,
    ).toBe(false);
    expect(
      IngestionRequestSchema.safeParse({
        commitSha: validSha.toUpperCase(),
        requestedRef: 'main',
      }).success,
    ).toBe(false);
    expect(
      IngestionRequestSchema.safeParse({
        commitSha: 'g'.repeat(40),
        requestedRef: 'main',
      }).success,
    ).toBe(false);
    expect(
      IngestionRequestSchema.safeParse({
        commitSha: validSha,
        requestedRef: '',
      }).success,
    ).toBe(false);
  });

  it('validates versioned repository, list, revision, and ingestion status responses', () => {
    const now = '2026-12-09T18:00:00Z';
    const repoId = '11111111-1111-4111-8111-111111111111';
    const revId = '22222222-2222-4222-8222-222222222222';
    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

    const repo = {
      id: repoId,
      canonicalUrl: 'https://github.com/forgelens/core',
      provider: 'GITHUB' as const,
      owner: 'forgelens',
      name: 'core',
      defaultBranch: 'main',
      status: 'ACTIVE' as const,
      createdAt: now,
      updatedAt: now,
    };

    expect(
      RepositoryResponseSchema.parse({
        contractVersion: REPOSITORY_CONTRACT_VERSION,
        repository: repo,
      }).repository.id,
    ).toBe(repoId);

    expect(
      RepositoryListResponseSchema.parse({
        contractVersion: REPOSITORY_CONTRACT_VERSION,
        items: [repo],
        total: 1,
      }).total,
    ).toBe(1);

    expect(
      RevisionResponseSchema.parse({
        contractVersion: REPOSITORY_CONTRACT_VERSION,
        revision: {
          id: revId,
          repositoryId: repoId,
          commitSha: sha,
          requestedRef: 'main',
          commitMessage: 'feat: initial commit',
          authorName: 'ForgeLens Bot',
          authorEmail: 'bot@forgelens.dev',
          committedAt: now,
          snapshotStatus: 'COMPLETED',
          snapshotError: null,
          attemptCount: 1,
          lastAttemptAt: now,
          completedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      }).revision.commitSha,
    ).toBe(sha);

    expect(
      IngestionStatusResponseSchema.parse({
        contractVersion: REPOSITORY_CONTRACT_VERSION,
        repositoryId: repoId,
        revisionId: revId,
        commitSha: sha,
        requestedRef: 'main',
        status: 'QUEUED',
        attemptCount: 0,
        error: null,
        lastAttemptAt: null,
        completedAt: null,
        updatedAt: now,
      }).status,
    ).toBe('QUEUED');
  });

  it('validates shared repository JSON fixtures', () => {
    expect(
      CreateRepositoryRequestSchema.safeParse(readFixture('create-repository.valid.json')).success,
    ).toBe(true);
    expect(
      CreateRepositoryRequestSchema.safeParse(readFixture('create-repository.invalid.json'))
        .success,
    ).toBe(false);

    expect(
      IngestionRequestSchema.safeParse(readFixture('ingestion-request.valid.json')).success,
    ).toBe(true);
    expect(
      IngestionRequestSchema.safeParse(readFixture('ingestion-request.invalid.json')).success,
    ).toBe(false);

    expect(
      IngestionStatusResponseSchema.safeParse(readFixture('ingestion-status.valid.json')).success,
    ).toBe(true);
    expect(
      IngestionStatusResponseSchema.safeParse(readFixture('ingestion-status.invalid.json')).success,
    ).toBe(false);
  });
});

describe('ingestion state machine', () => {
  it('allows expected forward transitions', () => {
    expect(canTransitionIngestionStatus('PENDING', 'QUEUED')).toBe(true);
    expect(canTransitionIngestionStatus('QUEUED', 'FETCHING')).toBe(true);
    expect(canTransitionIngestionStatus('FETCHING', 'SNAPSHOTTING')).toBe(true);
    expect(canTransitionIngestionStatus('SNAPSHOTTING', 'COMPLETED')).toBe(true);
  });

  it('rejects arbitrary state jumps', () => {
    expect(canTransitionIngestionStatus('PENDING', 'COMPLETED')).toBe(false);
    expect(canTransitionIngestionStatus('QUEUED', 'SNAPSHOTTING')).toBe(false);
    expect(canTransitionIngestionStatus('FETCHING', 'PENDING')).toBe(false);
    expect(() => assertIngestionTransition('PENDING', 'COMPLETED')).toThrow(
      'Invalid ingestion state transition from PENDING to COMPLETED',
    );
  });

  it('supports retrying only from FAILED without allowing terminal transitions', () => {
    expect(canRetryIngestion('FAILED')).toBe(true);
    expect(canTransitionIngestionStatus('FAILED', 'QUEUED')).toBe(true);
    expect(canRetryIngestion('COMPLETED')).toBe(false);
    expect(canRetryIngestion('CANCELLED')).toBe(false);
    expect(canRetryIngestion('PENDING')).toBe(false);
  });

  it('enforces terminal states COMPLETED and CANCELLED', () => {
    expect(isTerminalIngestionStatus('COMPLETED')).toBe(true);
    expect(isTerminalIngestionStatus('CANCELLED')).toBe(true);
    expect(isTerminalIngestionStatus('FAILED')).toBe(false);

    for (const target of IngestionStatusSchema.options) {
      expect(ALLOWED_INGESTION_TRANSITIONS.COMPLETED).toEqual([]);
      expect(ALLOWED_INGESTION_TRANSITIONS.CANCELLED).toEqual([]);
      expect(canTransitionIngestionStatus('COMPLETED', target)).toBe(false);
      expect(canTransitionIngestionStatus('CANCELLED', target)).toBe(false);
    }
  });
});
