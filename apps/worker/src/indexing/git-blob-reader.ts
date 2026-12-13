import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import {
  buildHardenedGitConfigArgs,
  buildSanitizedGitEnv,
  GitExecutionError,
} from '../git/git-exec.js';

const OBJECT_SHA_REGEX = /^[0-9a-f]{40,64}$/;
const HEADER_REGEX = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) ([0-9]+)$/;
const MISSING_REGEX = /^([0-9a-f]{40,64}) missing$/;
const MAX_HEADER_LINE_BYTES = 256;
const MAX_STDERR_BYTES = 65_536;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export interface ReadGitBlobsOptions {
  repoPath: string;
  objectShas: readonly string[];
  maxBlobBytes: number;
  maxTotalBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Internal override for deterministic protocol tests. */
  command?: readonly [string, ...string[]];
}

export interface GitBlobEntry {
  objectSha: string;
  sizeBytes: number;
  content: string;
}

class CatFileBatchParser {
  private readonly expectedShas: readonly string[];
  private readonly maxBlobBytes: number;
  private readonly maxTotalBytes: number;
  private readonly results: GitBlobEntry[] = [];

  private state: 'HEADER' | 'BODY' | 'TRAILER' | 'DONE' = 'HEADER';
  private pending: Buffer = Buffer.alloc(0);
  private currentSha = '';
  private currentSize = 0;
  private totalRetainedBytes = 0;

  constructor(expectedShas: readonly string[], maxBlobBytes: number, maxTotalBytes: number) {
    this.expectedShas = expectedShas;
    this.maxBlobBytes = maxBlobBytes;
    this.maxTotalBytes = maxTotalBytes;
    if (expectedShas.length === 0) {
      this.state = 'DONE';
    }
  }

  push(chunk: Buffer): void {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);

    while (this.pending.length > 0) {
      if (this.state === 'DONE') {
        throw new GitExecutionError(
          'GIT_BATCH_MALFORMED_OUTPUT',
          'Unexpected trailing bytes after expected git cat-file --batch objects',
          false,
        );
      }

      if (this.state === 'HEADER') {
        const nlIdx = this.pending.indexOf(0x0a);
        if (nlIdx === -1) {
          if (this.pending.length > MAX_HEADER_LINE_BYTES) {
            throw new GitExecutionError(
              'GIT_BATCH_MALFORMED_HEADER',
              'git cat-file --batch header line exceeded maximum length',
              false,
            );
          }
          return;
        }
        if (nlIdx > MAX_HEADER_LINE_BYTES) {
          throw new GitExecutionError(
            'GIT_BATCH_MALFORMED_HEADER',
            'git cat-file --batch header line exceeded maximum length',
            false,
          );
        }

        const headerLine = this.pending.subarray(0, nlIdx).toString('utf8');
        this.pending = this.pending.subarray(nlIdx + 1);

        const expectedSha = this.expectedShas[this.results.length]!;
        const missingMatch = MISSING_REGEX.exec(headerLine);
        if (missingMatch) {
          throw new GitExecutionError(
            'GIT_BLOB_MISSING',
            `Git object '${missingMatch[1]}' is missing from snapshot`,
            false,
          );
        }

        const headerMatch = HEADER_REGEX.exec(headerLine);
        if (!headerMatch) {
          throw new GitExecutionError(
            'GIT_BATCH_MALFORMED_HEADER',
            'Malformed header line from git cat-file --batch',
            false,
          );
        }

        const [, actualSha, objType, sizeRaw] = headerMatch;
        if (actualSha !== expectedSha) {
          throw new GitExecutionError(
            'GIT_BATCH_ORDER_MISMATCH',
            `Expected object '${expectedSha}' but received '${actualSha}'`,
            false,
          );
        }
        if (objType !== 'blob') {
          throw new GitExecutionError(
            'GIT_OBJECT_NOT_BLOB',
            `Expected blob object for '${actualSha}', received '${objType}'`,
            false,
          );
        }

        const sizeBytes = Number(sizeRaw);
        if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
          throw new GitExecutionError(
            'GIT_BATCH_MALFORMED_HEADER',
            `Invalid blob size declared for '${actualSha}'`,
            false,
          );
        }
        if (sizeBytes > this.maxBlobBytes) {
          throw new GitExecutionError(
            'GIT_BLOB_TOO_LARGE',
            `Blob '${actualSha}' size ${sizeBytes} exceeds maxBlobBytes ${this.maxBlobBytes}`,
            false,
          );
        }
        if (this.totalRetainedBytes + sizeBytes > this.maxTotalBytes) {
          throw new GitExecutionError(
            'GIT_BATCH_TOTAL_BYTES_EXCEEDED',
            `Batch blob bytes exceeded maxTotalBytes ${this.maxTotalBytes}`,
            false,
          );
        }

        this.currentSha = actualSha;
        this.currentSize = sizeBytes;
        this.state = 'BODY';
        continue;
      }

      if (this.state === 'BODY') {
        if (this.pending.length < this.currentSize) {
          return;
        }
        const body = this.pending.subarray(0, this.currentSize);
        this.pending = this.pending.subarray(this.currentSize);

        let content: string;
        try {
          content = utf8Decoder.decode(body);
        } catch {
          throw new GitExecutionError(
            'GIT_BLOB_INVALID_UTF8',
            `Blob '${this.currentSha}' contains invalid UTF-8 bytes`,
            false,
          );
        }

        this.totalRetainedBytes += this.currentSize;
        this.results.push({
          objectSha: this.currentSha,
          sizeBytes: this.currentSize,
          content,
        });
        this.state = 'TRAILER';
        continue;
      }

      if (this.state === 'TRAILER') {
        if (this.pending.length < 1) {
          return;
        }
        const delimiter = this.pending[0];
        this.pending = this.pending.subarray(1);
        if (delimiter !== 0x0a) {
          throw new GitExecutionError(
            'GIT_BATCH_MISSING_DELIMITER',
            `Expected trailing LF delimiter after blob '${this.currentSha}'`,
            false,
          );
        }
        this.state = this.results.length >= this.expectedShas.length ? 'DONE' : 'HEADER';
      }
    }
  }

  finish(): GitBlobEntry[] {
    if (this.state !== 'DONE' || this.pending.length > 0) {
      throw new GitExecutionError(
        'GIT_BATCH_TRUNCATED',
        'git cat-file --batch stream ended before all objects and delimiters were received',
        false,
      );
    }
    return this.results;
  }
}

/**
 * Parses a raw `git cat-file --batch` Buffer stream against expected object SHAs.
 * Exported for direct deterministic framing tests.
 */
export function parseCatFileBatchChunks(
  chunks: readonly Buffer[],
  expectedShas: readonly string[],
  limits: { maxBlobBytes: number; maxTotalBytes: number },
): GitBlobEntry[] {
  const parser = new CatFileBatchParser(expectedShas, limits.maxBlobBytes, limits.maxTotalBytes);
  for (const chunk of chunks) {
    parser.push(chunk);
  }
  return parser.finish();
}

function killChild(child: ReturnType<typeof spawn>): void {
  if (!child.killed) {
    try {
      child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    } catch {
      // Child already exited
    }
  }
}

/**
 * Reads an ordered batch of verified Git blob objects from a bare snapshot using
 * `git cat-file --batch` without checking out files or executing repository code.
 */
export async function readGitBlobsBatch(options: ReadGitBlobsOptions): Promise<GitBlobEntry[]> {
  if (options.objectShas.length === 0) {
    return [];
  }

  for (const sha of options.objectShas) {
    if (!OBJECT_SHA_REGEX.test(sha)) {
      throw new GitExecutionError(
        'GIT_INVALID_OBJECT_SHA',
        `Invalid Git object SHA '${sha}'`,
        false,
      );
    }
  }

  if (options.signal?.aborted) {
    throw new GitExecutionError('GIT_BLOB_READ_ABORTED', 'Git blob read was cancelled', false);
  }

  const [exe, ...args] = options.command ?? [
    'git',
    ...buildHardenedGitConfigArgs(false),
    'cat-file',
    '--batch',
  ];

  const parser = new CatFileBatchParser(
    options.objectShas,
    options.maxBlobBytes,
    options.maxTotalBytes,
  );

  return new Promise<GitBlobEntry[]>((resolve, reject) => {
    let settled = false;
    let pendingError: Error | null = null;
    let stderrBytes = 0;
    const stderrChunks: Buffer[] = [];

    const child = spawn(exe, args, {
      cwd: options.repoPath,
      env: buildSanitizedGitEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const fail = (err: Error) => {
      if (settled || pendingError !== null) return;
      pendingError = err;
      cleanup();
      killChild(child);
      if (child.exitCode !== null || child.signalCode !== null) {
        settleReject(err);
      }
    };

    const onAbort = () => {
      fail(new GitExecutionError('GIT_BLOB_READ_ABORTED', 'Git blob read was cancelled', false));
    };

    const timer = setTimeout(() => {
      fail(
        new GitExecutionError(
          'GIT_BLOB_READ_TIMEOUT',
          `git cat-file --batch timed out after ${options.timeoutMs}ms`,
          true,
        ),
      );
    }, options.timeoutMs);

    options.signal?.addEventListener('abort', onAbort, { once: true });

    const stdout = child.stdout as Readable;
    const stderr = child.stderr as Readable;

    stdout.on('data', (chunk: Buffer) => {
      if (settled || pendingError !== null) return;
      try {
        parser.push(chunk);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });

    stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.on('error', (err) => {
      if (pendingError !== null) {
        settleReject(pendingError);
        return;
      }
      settleReject(
        new GitExecutionError('GIT_SPAWN_ERROR', `Failed to execute git: ${err.message}`, true),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      cleanup();
      if (pendingError !== null) {
        settled = true;
        reject(pendingError);
        return;
      }
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
        settled = true;
        reject(
          new GitExecutionError(
            'GIT_BATCH_EXIT_ERROR',
            `git cat-file --batch exited with code ${code}: ${stderrText}`,
            true,
          ),
        );
        return;
      }

      try {
        const entries = parser.finish();
        settled = true;
        resolve(entries);
      } catch (err) {
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    child.stdin?.on('error', () => {
      // Child may exit early before consuming all stdin; close/error handlers settle promise
    });

    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    const input = `${options.objectShas.join('\n')}\n`;
    child.stdin?.end(input, 'utf8');
  });
}
