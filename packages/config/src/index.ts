import { z } from 'zod';

export const NodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');
export const LogLevelSchema = z
  .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  .default('info');

export const ApiEnvSchema = z.object({
  NODE_ENV: NodeEnvSchema,
  LOG_LEVEL: LogLevelSchema,
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().min(1),
  ANALYZER_BASE_URL: z.string().url().default('http://localhost:8000'),
});
export type ApiEnv = z.infer<typeof ApiEnvSchema>;

export const WorkerEnvSchema = z
  .object({
    NODE_ENV: NodeEnvSchema,
    LOG_LEVEL: LogLevelSchema,
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(3002),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(1),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(1000),
    OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(10),
    RECOVERY_POLL_INTERVAL_MS: z.coerce.number().int().min(200).max(60000).default(5000),
    WORKER_LEASE_MS: z.coerce.number().int().min(5000).max(600000).default(60000),
    SNAPSHOT_STORAGE_DIR: z.string().min(1).default('./data/snapshots'),
    GIT_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
    GIT_MAX_OUTPUT_BYTES: z.coerce.number().int().min(4096).max(52428800).default(2097152),
    GIT_MAX_SNAPSHOT_BYTES: z.coerce.number().int().min(1048576).max(2147483648).default(268435456),
    INVENTORY_VERSION: z.string().min(1).default('1.0.0'),
    INVENTORY_MAX_FILES: z.coerce.number().int().min(1).max(250000).default(25000),
    INVENTORY_MAX_FILE_BYTES: z.coerce.number().int().min(1024).max(52428800).default(1048576),
    INVENTORY_MAX_TOTAL_ELIGIBLE_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(1073741824)
      .default(52428800),
    INVENTORY_MAX_TREE_OUTPUT_BYTES: z.coerce
      .number()
      .int()
      .min(4096)
      .max(134217728)
      .default(8388608),
    INVENTORY_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
    ANALYZER_BASE_URL: z.string().url().default('http://localhost:8000'),
    ANALYZER_INTERNAL_TOKEN: z
      .string()
      .transform((val) => {
        const trimmed = val.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      })
      .optional(),
    ANALYZER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(40000),
    ANALYZER_MAX_RESPONSE_BYTES: z.coerce.number().int().min(4096).max(134217728).default(16777216),
    INDEXING_VERSION_CACHE_TTL_MS: z.coerce.number().int().min(1000).max(600000).default(60000),
    INDEXING_BATCH_MAX_FILES: z.coerce.number().int().min(1).max(500).default(50),
    INDEXING_BATCH_MAX_BYTES: z.coerce.number().int().min(4096).max(52428800).default(2097152),
    ENABLE_AUTO_INDEXING: z
      .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform((val) => val === true || val === 'true' || val === '1')
      .default(true),
    INDEXING_ANALYZER_VERSION: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .default('0.1.0'),
    INDEXING_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600000).default(120000),
    INDEXING_PARSE_TIMEOUT_MS: z.coerce.number().int().min(100).max(300000).default(5000),
    INDEXING_COMPILER_TIMEOUT_MS: z.coerce.number().int().min(100).max(300000).default(5000),
    INDEXING_MAX_FILE_BYTES: z.coerce.number().int().min(1024).max(52428800).default(1048576),
    INDEXING_MAX_AST_NODES: z.coerce.number().int().min(100).max(10000000).default(500000),
    INDEXING_COMPILER_MAX_OLD_SPACE_MB: z.coerce.number().int().min(64).max(4096).default(256),
    INDEXING_ENABLE_COMPILER_ENRICHMENT: z
      .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform((val) => val === true || val === 'true' || val === '1')
      .default(false),
    INDEXING_CLEANUP_BATCH_SIZE: z.coerce.number().int().min(10).max(5000).default(500),
  })
  .superRefine((val, ctx) => {
    if (
      val.NODE_ENV === 'production' &&
      (!val.ANALYZER_INTERNAL_TOKEN || val.ANALYZER_INTERNAL_TOKEN.length < 32)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'ANALYZER_INTERNAL_TOKEN must be at least 32 characters in production',
        path: ['ANALYZER_INTERNAL_TOKEN'],
      });
    }
  });
export type WorkerEnv = z.infer<typeof WorkerEnvSchema>;

export function parseEnv<T extends z.ZodTypeAny>(
  schema: T,
  env: Record<string, string | undefined> = process.env,
): z.infer<T> {
  const result = schema.safeParse(env);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return result.data;
}
