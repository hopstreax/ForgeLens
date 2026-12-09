import { z } from 'zod';

export const INTERNAL_ANALYZER_CONTRACT_VERSION = 'v1' as const;

export const HealthStatusSchema = z.enum(['ok', 'degraded', 'unavailable']);
export type HealthStatus = z.infer<typeof HealthStatusSchema>;

export const DependencyCheckSchema = z.object({
  status: z.enum(['ok', 'error']),
  latencyMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
});
export type DependencyCheck = z.infer<typeof DependencyCheckSchema>;

export const ApiHealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.literal('api'),
  version: z.string().min(1),
  timestamp: z.string().datetime(),
});
export type ApiHealthResponse = z.infer<typeof ApiHealthResponseSchema>;

export const ApiReadinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  service: z.literal('api'),
  checks: z.object({
    database: DependencyCheckSchema,
  }),
  timestamp: z.string().datetime(),
});
export type ApiReadinessResponse = z.infer<typeof ApiReadinessResponseSchema>;

export const AnalyzerHealthResponseSchema = z.object({
  status: HealthStatusSchema,
  service: z.literal('analyzer'),
  contractVersion: z.literal(INTERNAL_ANALYZER_CONTRACT_VERSION),
  version: z.string().min(1),
  timestamp: z.string().datetime(),
});
export type AnalyzerHealthResponse = z.infer<typeof AnalyzerHealthResponseSchema>;

export const ApiErrorResponseSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
    requestId: z.string().optional(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
