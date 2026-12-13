import type {
  AnalyzeSymbolsRequest,
  AnalyzeSymbolsResponse,
  AnalyzerVersionInfo,
} from '@forgelens/contracts';
import { describe, expect, it, vi } from 'vitest';
import { AnalyzerClient, AnalyzerClientError } from './analyzer-client.js';

const VERSION_INFO: AnalyzerVersionInfo = {
  contractVersion: 'v1',
  analyzerVersion: '0.1.0',
  normalizationVersion: '1.0.0',
  treeSitterVersion: '0.26.1',
  tsGrammarVersion: '0.23.2',
  jsGrammarVersion: '0.25.0',
  typescriptVersion: null,
  effectiveVersionHash: 'a'.repeat(64),
};

const SAMPLE_REQUEST: AnalyzeSymbolsRequest = {
  contractVersion: 'v1',
  revisionId: '11111111-1111-4111-8111-111111111111',
  commitSha: 'b'.repeat(40),
  indexId: '22222222-2222-4222-8222-222222222222',
  generation: 1,
  analyzerVersion: '0.1.0',
  enableCompilerEnrichment: false,
  files: [
    {
      path: 'src/index.ts',
      objectSha: 'c'.repeat(40),
      language: 'typescript',
      content: 'export const x = 1;',
    },
  ],
  configFiles: [],
  limits: {
    parseTimeoutMs: 5000,
    compilerTimeoutMs: 5000,
    maxFileBytes: 1_048_576,
    maxAstNodes: 500_000,
    compilerMaxOldSpaceMb: 256,
  },
};

const SAMPLE_RESPONSE: AnalyzeSymbolsResponse = {
  contractVersion: 'v1',
  revisionId: SAMPLE_REQUEST.revisionId,
  commitSha: SAMPLE_REQUEST.commitSha,
  indexId: SAMPLE_REQUEST.indexId,
  generation: SAMPLE_REQUEST.generation,
  versionInfo: VERSION_INFO,
  semanticStatus: 'SKIPPED',
  semanticFailureReason: null,
  indexedFileCount: 1,
  symbols: [],
  moduleEdges: [],
  diagnostics: [],
  durationMs: 12,
};

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const PINNED_HASH = VERSION_INFO.effectiveVersionHash;
const NEW_HASH = 'f'.repeat(64);
const PIN_OPTS = { expectedEffectiveVersionHash: PINNED_HASH };

describe('AnalyzerClient', () => {
  it('fetches, validates, caches, and invalidates /internal/v1/version with auth header', async () => {
    let nowMs = 1_000;
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('http://analyzer.local/internal/v1/version');
      expect((init?.headers as Record<string, string>)['x-internal-service-token']).toBe(
        's'.repeat(32),
      );
      return jsonResponse(VERSION_INFO);
    });

    const client = new AnalyzerClient({
      baseUrl: 'http://analyzer.local/',
      internalToken: 's'.repeat(32),
      versionCacheTtlMs: 60_000,
      fetchImpl: fetchMock,
      clock: () => nowMs,
    });

    const v1 = await client.getVersion();
    const v2 = await client.getVersion();
    expect(v1).toEqual(VERSION_INFO);
    expect(v2).toEqual(VERSION_INFO);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Cache expiry triggers re-fetch
    nowMs += 61_000;
    await client.getVersion();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Explicit invalidation triggers re-fetch
    client.invalidateVersionCache();
    await client.getVersion();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('enforces mandatory version pinning across batches and cache invalidation', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new AnalyzerClient({ baseUrl: 'http://analyzer.local', fetchImpl: fetchMock });

    // Missing expectedEffectiveVersionHash rejected before any HTTP call
    await expect(
      // @ts-expect-error testing runtime enforcement when callers omit the required pin
      client.analyzeSymbols(SAMPLE_REQUEST),
    ).rejects.toMatchObject({
      code: 'ANALYZER_VERSION_PIN_REQUIRED',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);
    await expect(
      client.analyzeSymbols(SAMPLE_REQUEST, { expectedEffectiveVersionHash: 'not-a-sha256' }),
    ).rejects.toMatchObject({
      code: 'ANALYZER_VERSION_PIN_REQUIRED',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);
    expect(fetchMock).not.toHaveBeenCalled();

    // Batch 0 matches pinned hash
    fetchMock.mockResolvedValueOnce(jsonResponse(SAMPLE_RESPONSE));
    const ok = await client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS);
    expect(ok).toEqual(SAMPLE_RESPONSE);

    // Explicit version mismatch rejected
    fetchMock.mockResolvedValueOnce(jsonResponse(SAMPLE_RESPONSE));
    await expect(
      client.analyzeSymbols(SAMPLE_REQUEST, { expectedEffectiveVersionHash: NEW_HASH }),
    ).rejects.toMatchObject({
      code: 'ANALYZER_VERSION_MISMATCH',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);

    // Analyzer version changing between batches fails the later batch
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ...SAMPLE_RESPONSE,
        versionInfo: { ...VERSION_INFO, effectiveVersionHash: NEW_HASH },
      }),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_VERSION_MISMATCH',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);

    // Cache invalidation + fresh version endpoint returning NEW_HASH must NOT
    // substitute for the caller's already-pinned run hash
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...VERSION_INFO, effectiveVersionHash: NEW_HASH }),
    );
    client.invalidateVersionCache();
    const refreshed = await client.getVersion();
    expect(refreshed.effectiveVersionHash).toBe(NEW_HASH);

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ...SAMPLE_RESPONSE,
        versionInfo: { ...VERSION_INFO, effectiveVersionHash: NEW_HASH },
      }),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_VERSION_MISMATCH',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);

    // Correlation mismatch rejected
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...SAMPLE_RESPONSE, generation: 99 }));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_CORRELATION_MISMATCH',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    } satisfies Partial<AnalyzerClientError>);
  });

  it('rejects invalid JSON, schema mismatches, and oversized responses with SPLIT_BATCH disposition', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new AnalyzerClient({
      baseUrl: 'http://analyzer.local',
      maxResponseBytes: 128,
      fetchImpl: fetchMock,
    });

    fetchMock.mockResolvedValueOnce(new Response('{bad-json', { status: 200 }));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_INVALID_RESPONSE',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ contractVersion: 'v1' }));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_INVALID_RESPONSE',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    // Content-Length exceeding maxResponseBytes triggers SPLIT_BATCH, not blind retry
    fetchMock.mockResolvedValueOnce(
      new Response('x', { status: 200, headers: { 'content-length': '256' } }),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_RESPONSE_TOO_LARGE',
      retryable: false,
      retryDisposition: 'SPLIT_BATCH',
    });

    // Streaming chunked response without Content-Length exceeding maxResponseBytes
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(80)));
        controller.enqueue(new TextEncoder().encode('y'.repeat(80)));
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(new Response(bigStream, { status: 200 }));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_RESPONSE_TOO_LARGE',
      retryable: false,
      retryDisposition: 'SPLIT_BATCH',
    });
  });

  it('maps 401, 403, all three 413 codes, 5xx, timeout, cancellation, and transport errors distinctly', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = new AnalyzerClient({
      baseUrl: 'http://analyzer.local',
      requestTimeoutMs: 50,
      fetchImpl: fetchMock,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'missing token' } }, 401),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_UNAUTHORIZED',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({}, 403));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_FORBIDDEN',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'ANALYZER_FILE_TOO_LARGE', message: 'file big' } }, 413),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_FILE_TOO_LARGE',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'ANALYZER_CONFIG_TOO_LARGE', message: 'cfg big' } }, 413),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_CONFIG_TOO_LARGE',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'ANALYZER_REQUEST_TOO_LARGE', message: 'req big' } }, 413),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_REQUEST_TOO_LARGE',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({}, 503));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_BUSY',
      retryable: true,
      retryDisposition: 'RETRY_SAME_REQUEST',
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({}, 502));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_SERVER_ERROR',
      retryable: true,
      retryDisposition: 'RETRY_SAME_REQUEST',
    });

    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_TRANSPORT_ERROR',
      retryable: true,
      retryDisposition: 'RETRY_SAME_REQUEST',
    });

    // Timeout remains retryable with RETRY_SAME_REQUEST
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    await expect(client.analyzeSymbols(SAMPLE_REQUEST, PIN_OPTS)).rejects.toMatchObject({
      code: 'ANALYZER_TIMEOUT',
      retryable: true,
      retryDisposition: 'RETRY_SAME_REQUEST',
    });

    // Explicit caller cancellation before fetch is non-retryable
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      client.analyzeSymbols(SAMPLE_REQUEST, { ...PIN_OPTS, signal: preAborted.signal }),
    ).rejects.toMatchObject({
      code: 'ANALYZER_CANCELLED',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });

    // Explicit caller cancellation mid-flight is non-retryable and distinct from timeout
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const pending = client.analyzeSymbols(SAMPLE_REQUEST, {
      ...PIN_OPTS,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'ANALYZER_CANCELLED',
      retryable: false,
      retryDisposition: 'NON_RETRYABLE',
    });
  });
});
