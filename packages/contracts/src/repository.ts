import { z } from 'zod';

export const REPOSITORY_CONTRACT_VERSION = 'v1' as const;

export const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/;

export const CommitShaSchema = z
  .string()
  .regex(COMMIT_SHA_REGEX, 'Commit SHA must be a 40-character lowercase hexadecimal SHA-1');
export type CommitSha = z.infer<typeof CommitShaSchema>;

export const CanonicalRepoUrlSchema = z
  .string()
  .url('Repository URL must be a valid URL')
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    { message: 'Repository URL must use http or https protocol' },
  );

export const RepositoryProviderSchema = z.enum(['GITHUB', 'GITLAB', 'BITBUCKET', 'GENERIC_GIT']);
export type RepositoryProvider = z.infer<typeof RepositoryProviderSchema>;

export const RepositoryStatusSchema = z.enum(['ACTIVE', 'ARCHIVED', 'ERROR']);
export type RepositoryStatus = z.infer<typeof RepositoryStatusSchema>;

export const IngestionStatusSchema = z.enum([
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'FETCHING',
  'SNAPSHOTTING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
export type IngestionStatus = z.infer<typeof IngestionStatusSchema>;

export const IngestionExecutionStageSchema = z.enum([
  'RESOLVING_REF',
  'FETCHING',
  'VERIFYING_SNAPSHOT',
]);
export type IngestionExecutionStage = z.infer<typeof IngestionExecutionStageSchema>;

export const SnapshotStatusSchema = z.enum(['PENDING', 'FETCHING', 'VERIFIED', 'FAILED']);
export type SnapshotStatus = z.infer<typeof SnapshotStatusSchema>;

export const IndexingStatusSchema = z.enum([
  'PENDING',
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);
export type IndexingStatus = z.infer<typeof IndexingStatusSchema>;

export const TERMINAL_INGESTION_STATUSES: readonly IngestionStatus[] = ['COMPLETED', 'CANCELLED'];
export const ACTIVE_INGESTION_STATUSES: readonly IngestionStatus[] = [
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'FETCHING',
  'SNAPSHOTTING',
];

export const ALLOWED_INGESTION_TRANSITIONS: Record<IngestionStatus, readonly IngestionStatus[]> = {
  PENDING: ['QUEUED', 'FAILED', 'CANCELLED'],
  QUEUED: ['PROCESSING', 'FETCHING', 'FAILED', 'CANCELLED'],
  PROCESSING: ['QUEUED', 'COMPLETED', 'FAILED', 'CANCELLED'],
  FETCHING: ['SNAPSHOTTING', 'FAILED', 'CANCELLED'],
  SNAPSHOTTING: ['COMPLETED', 'FAILED', 'CANCELLED'],
  FAILED: ['QUEUED'],
  COMPLETED: [],
  CANCELLED: [],
};

export function isActiveIngestionStatus(status: IngestionStatus): boolean {
  return ACTIVE_INGESTION_STATUSES.includes(status);
}

export function isTerminalIngestionStatus(status: IngestionStatus): boolean {
  return TERMINAL_INGESTION_STATUSES.includes(status);
}

export function canTransitionIngestionStatus(from: IngestionStatus, to: IngestionStatus): boolean {
  return ALLOWED_INGESTION_TRANSITIONS[from].includes(to);
}

export function assertIngestionTransition(from: IngestionStatus, to: IngestionStatus): void {
  if (!canTransitionIngestionStatus(from, to)) {
    throw new Error(`Invalid ingestion state transition from ${from} to ${to}`);
  }
}

export function canRetryIngestion(status: IngestionStatus): boolean {
  return status === 'FAILED';
}

export const CreateRepositoryRequestSchema = z.object({
  canonicalUrl: CanonicalRepoUrlSchema,
  provider: RepositoryProviderSchema,
  owner: z.string().trim().min(1, 'Repository owner is required').max(120),
  name: z.string().trim().min(1, 'Repository name is required').max(120),
  defaultBranch: z.string().trim().min(1).max(255).optional(),
});
export type CreateRepositoryRequest = z.infer<typeof CreateRepositoryRequestSchema>;

export const RegisterRepositoryRequestSchema = z.object({
  url: z.string().trim().min(1, 'Repository URL is required').max(2048),
  provider: RepositoryProviderSchema.optional(),
  defaultBranch: z.string().trim().min(1).max(255).optional(),
});
export type RegisterRepositoryRequest = z.infer<typeof RegisterRepositoryRequestSchema>;

export const RepositoryDtoSchema = z.object({
  id: z.string().uuid(),
  canonicalUrl: CanonicalRepoUrlSchema,
  provider: RepositoryProviderSchema,
  owner: z.string().min(1),
  name: z.string().min(1),
  defaultBranch: z.string().nullable(),
  status: RepositoryStatusSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositoryDto = z.infer<typeof RepositoryDtoSchema>;

export const RepositoryResponseSchema = z.object({
  contractVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  repository: RepositoryDtoSchema,
});
export type RepositoryResponse = z.infer<typeof RepositoryResponseSchema>;

export const RepositoryListResponseSchema = z.object({
  contractVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  items: z.array(RepositoryDtoSchema),
  total: z.number().int().nonnegative(),
});
export type RepositoryListResponse = z.infer<typeof RepositoryListResponseSchema>;

export const RepositoryRevisionDtoSchema = z.object({
  id: z.string().uuid(),
  repositoryId: z.string().uuid(),
  commitSha: CommitShaSchema,
  requestedRef: z.string().min(1),
  commitMessage: z.string().nullable(),
  authorName: z.string().nullable(),
  authorEmail: z.string().email().nullable(),
  committedAt: z.string().datetime().nullable(),
  snapshotStatus: IngestionStatusSchema,
  snapshotError: z.string().nullable(),
  attemptCount: z.number().int().nonnegative(),
  lastAttemptAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositoryRevisionDto = z.infer<typeof RepositoryRevisionDtoSchema>;

export const RevisionResponseSchema = z.object({
  contractVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  revision: RepositoryRevisionDtoSchema,
});
export type RevisionResponse = z.infer<typeof RevisionResponseSchema>;

export const RepositoryIndexDtoSchema = z.object({
  id: z.string().uuid(),
  revisionId: z.string().uuid(),
  analyzerVersion: z.string().min(1),
  idempotencyKey: z.string().min(1),
  status: IndexingStatusSchema,
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositoryIndexDto = z.infer<typeof RepositoryIndexDtoSchema>;

export const IngestionRequestSchema = z.object({
  commitSha: CommitShaSchema,
  requestedRef: z.string().trim().min(1, 'Requested ref is required').max(255),
});
export type IngestionRequest = z.infer<typeof IngestionRequestSchema>;

export const IngestionStatusResponseSchema = z.object({
  contractVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  repositoryId: z.string().uuid(),
  revisionId: z.string().uuid(),
  commitSha: CommitShaSchema,
  requestedRef: z.string().min(1),
  status: IngestionStatusSchema,
  attemptCount: z.number().int().nonnegative(),
  error: z.string().nullable(),
  lastAttemptAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
});
export type IngestionStatusResponse = z.infer<typeof IngestionStatusResponseSchema>;

export const REPOSITORY_INGESTION_QUEUE = 'repository-ingestion' as const;
export const OUTBOX_EVENT_INGESTION_REQUESTED = 'repository.ingestion.requested.v1' as const;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(value);
}

export const RequestedRefSchema = z
  .string()
  .trim()
  .min(1, 'Requested ref is required')
  .max(255, 'Requested ref must be at most 255 characters')
  .refine((val) => !hasControlOrWhitespace(val), {
    message: 'Requested ref must not contain whitespace or control characters',
  })
  .refine((val) => !val.includes('..') && !val.startsWith('/') && !val.endsWith('/'), {
    message: 'Requested ref contains invalid path sequence',
  });

export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1, 'Idempotency key cannot be empty')
  .max(128, 'Idempotency key must be at most 128 characters')
  .regex(/^[a-zA-Z0-9._:-]+$/, 'Idempotency key contains invalid characters');

export const RequestRepositoryIngestionSchema = z.object({
  requestedRef: RequestedRefSchema,
  idempotencyKey: IdempotencyKeySchema.optional(),
});
export type RequestRepositoryIngestion = z.infer<typeof RequestRepositoryIngestionSchema>;

export const RepositoryIngestionDtoSchema = z.object({
  id: z.string().uuid(),
  repositoryId: z.string().uuid(),
  revisionId: z.string().uuid().nullable(),
  requestedRef: z.string().min(1),
  idempotencyKey: z.string().nullable(),
  status: IngestionStatusSchema,
  executionStage: IngestionExecutionStageSchema.nullable(),
  attemptCount: z.number().int().nonnegative(),
  generation: z.number().int().positive(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositoryIngestionDto = z.infer<typeof RepositoryIngestionDtoSchema>;

export const RepositorySnapshotDtoSchema = z.object({
  id: z.string().uuid(),
  revisionId: z.string().uuid(),
  status: SnapshotStatusSchema,
  storageKey: z.string().min(1),
  objectFormat: z.string().min(1),
  verifiedAt: z.string().datetime().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositorySnapshotDto = z.infer<typeof RepositorySnapshotDtoSchema>;

export const RepositoryIngestionResponseSchema = z.object({
  contractVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  ingestion: RepositoryIngestionDtoSchema,
});
export type RepositoryIngestionResponse = z.infer<typeof RepositoryIngestionResponseSchema>;

export const OutboxIngestionRequestedPayloadSchema = z.object({
  schemaVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  ingestionId: z.string().uuid(),
  repositoryId: z.string().uuid(),
  requestedRef: RequestedRefSchema,
  generation: z.number().int().positive(),
});
export type OutboxIngestionRequestedPayload = z.infer<typeof OutboxIngestionRequestedPayloadSchema>;

export const RepositoryIngestionJobPayloadSchema = OutboxIngestionRequestedPayloadSchema.extend({
  outboxEventId: z.string().uuid(),
});
export type RepositoryIngestionJobPayload = z.infer<typeof RepositoryIngestionJobPayloadSchema>;

export const REPOSITORY_INVENTORY_QUEUE = 'repository-inventory' as const;
export const OUTBOX_EVENT_INVENTORY_REQUESTED = 'repository.inventory.requested.v1' as const;

export const InventoryStatusSchema = z.enum([
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
]);
export type InventoryStatus = z.infer<typeof InventoryStatusSchema>;

export const GitObjectTypeSchema = z.enum(['BLOB', 'COMMIT']);
export type GitObjectType = z.infer<typeof GitObjectTypeSchema>;

export const InventoryFileCategorySchema = z.enum([
  'SOURCE',
  'TEST',
  'CONFIG',
  'DOCUMENTATION',
  'BUILD_TOOLING',
  'GENERATED',
  'VENDORED',
  'BINARY',
  'UNKNOWN',
]);
export type InventoryFileCategory = z.infer<typeof InventoryFileCategorySchema>;

export const InventoryExclusionReasonSchema = z.enum([
  'SYMLINK',
  'SUBMODULE',
  'IGNORED_DIRECTORY',
  'GENERATED_FILE',
  'VENDORED_FILE',
  'BINARY_FILE',
  'OVERSIZED_FILE',
]);
export type InventoryExclusionReason = z.infer<typeof InventoryExclusionReasonSchema>;

export const OutboxInventoryRequestedPayloadSchema = z.object({
  schemaVersion: z.literal(REPOSITORY_CONTRACT_VERSION),
  inventoryId: z.string().uuid(),
  revisionId: z.string().uuid(),
  repositoryId: z.string().uuid(),
  commitSha: CommitShaSchema,
  inventoryVersion: z.string().min(1),
  generation: z.number().int().positive(),
});
export type OutboxInventoryRequestedPayload = z.infer<typeof OutboxInventoryRequestedPayloadSchema>;

export const RepositoryInventoryJobPayloadSchema = OutboxInventoryRequestedPayloadSchema.extend({
  outboxEventId: z.string().uuid(),
});
export type RepositoryInventoryJobPayload = z.infer<typeof RepositoryInventoryJobPayloadSchema>;

export const RepositoryInventoryDtoSchema = z.object({
  id: z.string().uuid(),
  revisionId: z.string().uuid(),
  inventoryVersion: z.string().min(1),
  idempotencyKey: z.string().min(1),
  status: InventoryStatusSchema,
  generation: z.number().int().positive(),
  attemptCount: z.number().int().nonnegative(),
  discoveredCount: z.number().int().nonnegative(),
  eligibleCount: z.number().int().nonnegative(),
  excludedCount: z.number().int().nonnegative(),
  totalEligibleBytes: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string().datetime().nullable(),
  completedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type RepositoryInventoryDto = z.infer<typeof RepositoryInventoryDtoSchema>;
