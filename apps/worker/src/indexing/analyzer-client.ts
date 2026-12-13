import {
  type AnalyzeSymbolsRequest,
  AnalyzeSymbolsRequestSchema,
  type AnalyzeSymbolsResponse,
  AnalyzeSymbolsResponseSchema,
  type AnalyzerVersionInfo,
  AnalyzerVersionInfoSchema,
} from '@forgelens/contracts';

export type AnalyzerClientErrorCode =
  | 'ANALYZER_TRANSPORT_ERROR'
  | 'ANALYZER_TIMEOUT'
  | 'ANALYZER_CANCELLED'
  | 'ANALYZER_UNAUTHORIZED'
  | 'ANALYZER_FORBIDDEN'
  | 'ANALYZER_BUSY'
  | 'ANALYZER_SERVER_ERROR'
  | 'ANALYZER_REQUEST_TOO_LARGE'
  | 'ANALYZER_FILE_TOO_LARGE'
  | 'ANALYZER_CONFIG_TOO_LARGE'
  | 'ANALYZER_VALIDATION_ERROR'
  | 'ANALYZER_INVALID_RESPONSE'
  | 'ANALYZER_RESPONSE_TOO_LARGE'
  | 'ANALYZER_VERSION_PIN_REQUIRED'
  | 'ANALYZER_VERSION_MISMATCH'
  | 'ANALYZER_CORRELATION_MISMATCH';

/**
 * Classifies how the future indexing processor should react to an analyzer failure:
 * - `RETRY_SAME_REQUEST`: transient failure eligible for normal retry of the same batch.
 * - `SPLIT_BATCH`: response exceeded the configured byte cap; do not blindly retry the
 *   same batch. Split multi-file batches deterministically and retry smaller sub-batches;
 *   treat a single-file batch exceeding the limit as a terminal per-file failure or abort.
 * - `NON_RETRYABLE`: permanent failure or caller cancellation; do not retry.
 */
export type AnalyzerRetryDisposition = 'RETRY_SAME_REQUEST' | 'SPLIT_BATCH' | 'NON_RETRYABLE';

export class AnalyzerClientError extends Error {
  readonly code: AnalyzerClientErrorCode;
  readonly retryable: boolean;
  readonly retryDisposition: AnalyzerRetryDisposition;
  readonly httpStatus: number | null;

  constructor(
    code: AnalyzerClientErrorCode,
    message: string,
    options: {
      retryable: boolean;
      retryDisposition?: AnalyzerRetryDisposition;
      httpStatus?: number | null;
    },
  ) {
    super(message);
    this.name = 'AnalyzerClientError';
    this.code = code;
    this.retryable = options.retryable;
    this.retryDisposition =
      options.retryDisposition ?? (options.retryable ? 'RETRY_SAME_REQUEST' : 'NON_RETRYABLE');
    this.httpStatus = options.httpStatus ?? null;
  }
}

export interface AnalyzerClientConfig {
  baseUrl: string;
  internalToken?: string | undefined;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  versionCacheTtlMs?: number;
  fetchImpl?: typeof fetch;
  clock?: () => number;
}

const DEFAULT_TIMEOUT_MS = 40_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16_777_216;
const DEFAULT_VERSION_CACHE_TTL_MS = 60_000;
const MAX_ERROR_BODY_BYTES = 65_536;
const EFFECTIVE_VERSION_HASH_REGEX = /^[0-9a-f]{64}$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
  abortController: AbortController,
): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      abortController.abort();
      throw new AnalyzerClientError(
        'ANALYZER_RESPONSE_TOO_LARGE',
        `Analyzer response Content-Length ${parsedLength} exceeds limit ${maxBytes}`,
        { retryable: false, retryDisposition: 'SPLIT_BATCH', httpStatus: response.status },
      );
    }
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          abortController.abort();
          throw new AnalyzerClientError(
            'ANALYZER_RESPONSE_TOO_LARGE',
            `Analyzer response stream exceeded limit ${maxBytes} bytes`,
            { retryable: false, retryDisposition: 'SPLIT_BATCH', httpStatus: response.status },
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return utf8Decoder.decode(merged);
  } catch {
    throw new AnalyzerClientError(
      'ANALYZER_INVALID_RESPONSE',
      'Analyzer response body is not valid UTF-8',
      { retryable: false, httpStatus: response.status },
    );
  }
}

function parseJsonObject(text: string, httpStatus: number): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AnalyzerClientError(
      'ANALYZER_INVALID_RESPONSE',
      'Analyzer response body is not valid JSON',
      { retryable: false, httpStatus },
    );
  }
}

function extractErrorEnvelope(text: string): { code?: string; message?: string } {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
    const message = typeof parsed?.error?.message === 'string' ? parsed.error.message : undefined;
    return {
      ...(code !== undefined ? { code } : {}),
      ...(message !== undefined ? { message } : {}),
    };
  } catch {
    return {};
  }
}

function mapHttpError(status: number, bodyText: string): AnalyzerClientError {
  const envelope = extractErrorEnvelope(bodyText);
  const safeMsg = envelope.message ?? `Analyzer returned HTTP ${status}`;

  if (status === 401) {
    return new AnalyzerClientError('ANALYZER_UNAUTHORIZED', safeMsg, {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status === 403) {
    return new AnalyzerClientError('ANALYZER_FORBIDDEN', safeMsg, {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status === 413) {
    if (envelope.code === 'ANALYZER_FILE_TOO_LARGE') {
      return new AnalyzerClientError('ANALYZER_FILE_TOO_LARGE', safeMsg, {
        retryable: false,
        httpStatus: status,
      });
    }
    if (envelope.code === 'ANALYZER_CONFIG_TOO_LARGE') {
      return new AnalyzerClientError('ANALYZER_CONFIG_TOO_LARGE', safeMsg, {
        retryable: false,
        httpStatus: status,
      });
    }
    return new AnalyzerClientError('ANALYZER_REQUEST_TOO_LARGE', safeMsg, {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status === 503) {
    return new AnalyzerClientError('ANALYZER_BUSY', safeMsg, {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status === 504) {
    return new AnalyzerClientError('ANALYZER_TIMEOUT', safeMsg, {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status >= 500) {
    return new AnalyzerClientError('ANALYZER_SERVER_ERROR', safeMsg, {
      retryable: true,
      httpStatus: status,
    });
  }
  return new AnalyzerClientError('ANALYZER_VALIDATION_ERROR', safeMsg, {
    retryable: false,
    httpStatus: status,
  });
}

export class AnalyzerClient {
  private readonly baseUrl: string;
  private readonly internalToken: string | undefined;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly versionCacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;

  private cachedVersion: { value: AnalyzerVersionInfo; expiresAtMs: number } | null = null;

  constructor(config: AnalyzerClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.internalToken = config.internalToken;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.versionCacheTtlMs = config.versionCacheTtlMs ?? DEFAULT_VERSION_CACHE_TTL_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.clock = config.clock ?? Date.now;
  }

  invalidateVersionCache(): void {
    this.cachedVersion = null;
  }

  private buildHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeJsonContentType) {
      headers['content-type'] = 'application/json';
    }
    if (this.internalToken !== undefined) {
      headers['x-internal-service-token'] = this.internalToken;
    }
    return headers;
  }

  private async executeRequest(
    path: string,
    init: { method: 'GET' | 'POST'; body?: string },
    signal?: AbortSignal,
  ): Promise<{
    response: Response;
    abortController: AbortController;
    clearTimer: () => void;
    classifyError: (err: unknown) => AnalyzerClientError;
  }> {
    if (signal?.aborted) {
      throw new AnalyzerClientError(
        'ANALYZER_CANCELLED',
        'Analyzer request was cancelled by caller',
        { retryable: false, retryDisposition: 'NON_RETRYABLE' },
      );
    }

    const abortController = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => abortController.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, this.requestTimeoutMs);

    const clearTimer = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    };

    const classifyError = (err: unknown): AnalyzerClientError => {
      if (err instanceof AnalyzerClientError) {
        return err;
      }
      if (timedOut) {
        return new AnalyzerClientError(
          'ANALYZER_TIMEOUT',
          `Analyzer request timed out after ${this.requestTimeoutMs}ms`,
          { retryable: true, retryDisposition: 'RETRY_SAME_REQUEST' },
        );
      }
      if (signal?.aborted) {
        return new AnalyzerClientError(
          'ANALYZER_CANCELLED',
          'Analyzer request was cancelled by caller',
          { retryable: false, retryDisposition: 'NON_RETRYABLE' },
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return new AnalyzerClientError(
        'ANALYZER_TRANSPORT_ERROR',
        `Analyzer transport failure: ${message}`,
        { retryable: true, retryDisposition: 'RETRY_SAME_REQUEST' },
      );
    };

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        headers: this.buildHeaders(init.method === 'POST'),
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: abortController.signal,
      });
      return { response, abortController, clearTimer, classifyError };
    } catch (err) {
      clearTimer();
      throw classifyError(err);
    }
  }

  async getVersion(options?: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<AnalyzerVersionInfo> {
    const now = this.clock();
    if (!options?.forceRefresh && this.cachedVersion && now < this.cachedVersion.expiresAtMs) {
      return this.cachedVersion.value;
    }

    const { response, abortController, clearTimer, classifyError } = await this.executeRequest(
      '/internal/v1/version',
      { method: 'GET' },
      options?.signal,
    );
    try {
      if (!response.ok) {
        const errText = await readBoundedResponseText(
          response,
          MAX_ERROR_BODY_BYTES,
          abortController,
        ).catch(() => '');
        throw mapHttpError(response.status, errText);
      }

      const rawText = await readBoundedResponseText(
        response,
        MAX_ERROR_BODY_BYTES,
        abortController,
      );
      const parsed = AnalyzerVersionInfoSchema.safeParse(parseJsonObject(rawText, response.status));
      if (!parsed.success) {
        throw new AnalyzerClientError(
          'ANALYZER_INVALID_RESPONSE',
          'Analyzer /internal/v1/version response failed schema validation',
          { retryable: false, httpStatus: response.status },
        );
      }

      this.cachedVersion = {
        value: parsed.data,
        expiresAtMs: this.clock() + this.versionCacheTtlMs,
      };
      return parsed.data;
    } catch (err) {
      throw classifyError(err);
    } finally {
      clearTimer();
    }
  }

  /**
   * Sends a validated analysis batch to `/internal/v1/analyze/symbols` and verifies
   * the response against the indexing run's pinned `expectedEffectiveVersionHash`.
   *
   * Callers must discover the analyzer version before batch 0, persist its
   * `effectiveVersionHash`, and pass that exact pinned hash to every batch call.
   * The client never substitutes its cached version hash for the caller's pin.
   */
  async analyzeSymbols(
    request: AnalyzeSymbolsRequest,
    options: {
      expectedEffectiveVersionHash: string;
      signal?: AbortSignal;
    },
  ): Promise<AnalyzeSymbolsResponse> {
    if (
      !options ||
      typeof options.expectedEffectiveVersionHash !== 'string' ||
      !EFFECTIVE_VERSION_HASH_REGEX.test(options.expectedEffectiveVersionHash)
    ) {
      throw new AnalyzerClientError(
        'ANALYZER_VERSION_PIN_REQUIRED',
        'A pinned 64-character lowercase hex expectedEffectiveVersionHash is required for analyzeSymbols',
        { retryable: false, retryDisposition: 'NON_RETRYABLE' },
      );
    }

    const pinnedVersionHash = options.expectedEffectiveVersionHash;
    const validatedRequest = AnalyzeSymbolsRequestSchema.parse(request);
    const body = JSON.stringify(validatedRequest);

    const { response, abortController, clearTimer, classifyError } = await this.executeRequest(
      '/internal/v1/analyze/symbols',
      { method: 'POST', body },
      options.signal,
    );
    try {
      if (!response.ok) {
        const errText = await readBoundedResponseText(
          response,
          MAX_ERROR_BODY_BYTES,
          abortController,
        ).catch(() => '');
        throw mapHttpError(response.status, errText);
      }

      const rawText = await readBoundedResponseText(
        response,
        this.maxResponseBytes,
        abortController,
      );
      const parsed = AnalyzeSymbolsResponseSchema.safeParse(
        parseJsonObject(rawText, response.status),
      );
      if (!parsed.success) {
        throw new AnalyzerClientError(
          'ANALYZER_INVALID_RESPONSE',
          'Analyzer /internal/v1/analyze/symbols response failed schema validation',
          { retryable: false, httpStatus: response.status },
        );
      }

      const data = parsed.data;
      if (
        data.contractVersion !== validatedRequest.contractVersion ||
        data.revisionId !== validatedRequest.revisionId ||
        data.commitSha !== validatedRequest.commitSha ||
        data.indexId !== validatedRequest.indexId ||
        data.generation !== validatedRequest.generation
      ) {
        throw new AnalyzerClientError(
          'ANALYZER_CORRELATION_MISMATCH',
          'Analyzer response correlation identifiers did not match the request',
          { retryable: false, httpStatus: response.status },
        );
      }

      if (data.versionInfo.effectiveVersionHash !== pinnedVersionHash) {
        throw new AnalyzerClientError(
          'ANALYZER_VERSION_MISMATCH',
          'Analyzer effectiveVersionHash did not match expected version lock',
          { retryable: false, httpStatus: response.status },
        );
      }

      return data;
    } catch (err) {
      throw classifyError(err);
    } finally {
      clearTimer();
    }
  }
}
