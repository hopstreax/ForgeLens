import { type ChildProcess, execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  MAX_SEMANTIC_STDIN_BYTES,
  type SemanticSubprocessRequest,
  SemanticSubprocessRequestSchema,
  type SemanticSubprocessResponse,
  SemanticSubprocessResponseSchema,
} from './subprocess-contracts.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export type SemanticSubprocessErrorCode =
  | 'SEMANTIC_INPUT_TOO_LARGE'
  | 'SEMANTIC_TIMEOUT'
  | 'SEMANTIC_CANCELLED'
  | 'SEMANTIC_SPAWN_FAILED'
  | 'SEMANTIC_OOM'
  | 'SEMANTIC_OUTPUT_LIMIT_EXCEEDED'
  | 'SEMANTIC_INVALID_RESPONSE'
  | 'SEMANTIC_SUBPROCESS_FAILED'
  | 'SEMANTIC_VERSION_MISMATCH';

export class SemanticSubprocessError extends Error {
  readonly code: SemanticSubprocessErrorCode;
  readonly retryable: boolean;

  constructor(code: SemanticSubprocessErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'SemanticSubprocessError';
    this.code = code;
    this.retryable = retryable;
  }
}

const ALLOWED_SYSTEM_ENV_KEYS = [
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
] as const;

/**
 * Constructs a minimal, credential-free environment for the isolated Node.js semantic
 * subprocess. Strips DATABASE_URL, REDIS_URL, GITHUB_TOKEN, ANALYZER_INTERNAL_TOKEN,
 * and all unrelated host environment variables.
 *
 * Note: On Windows development hosts, environment sanitization + subprocess separation is
 * NOT a complete OS security sandbox; production Linux deployments must enforce container/
 * cgroup memory/CPU limits, seccomp, read-only rootfs, and zero-egress network isolation.
 */
export function buildSanitizedSemanticEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
  };
  for (const key of ALLOWED_SYSTEM_ENV_KEYS) {
    const val = baseEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

function resolveDefaultWorkerCommand(maxOldSpaceMb: number): {
  command: string;
  args: string[];
} {
  const currentFile = fileURLToPath(import.meta.url);
  const currentDir = path.dirname(currentFile);
  const isTsSource = currentFile.endsWith('.ts');
  const memFlag = `--max-old-space-size=${maxOldSpaceMb}`;

  if (isTsSource) {
    const workerTs = path.join(currentDir, 'subprocess-worker.ts');
    const tsxCli = require.resolve('tsx/cli');
    return {
      command: process.execPath,
      args: [memFlag, tsxCli, workerTs],
    };
  }

  const workerJs = path.join(currentDir, 'subprocess-worker.js');
  return {
    command: process.execPath,
    args: [memFlag, workerJs],
  };
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === code
  );
}

function signalPosixProcessGroup(pid: number, signal: NodeJS.Signals | 0): 'signaled' | 'esrch' {
  try {
    process.kill(-pid, signal);
    return 'signaled';
  } catch (err) {
    if (isErrnoCode(err, 'ESRCH')) {
      return 'esrch';
    }
    throw err;
  }
}

export async function terminateProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }

  const waitForExit = new Promise<void>((resolve) => {
    const onClose = () => resolve();
    child.once('close', onClose);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off('close', onClose);
      resolve();
    }
  });

  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    // Run taskkill /T /F BEFORE direct child.kill so the Windows process tree is intact
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeout: 2_000,
    }).catch(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child
      }
    });
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child
      }
    }
    await Promise.race([waitForExit, new Promise<void>((r) => setTimeout(r, 500))]);
    return;
  }

  // On POSIX, target the dedicated process group (-pid) created via `detached: true`
  // independently of direct-child exit state so descendants cannot outlive the parent.
  if (signalPosixProcessGroup(pid, 'SIGTERM') === 'esrch') {
    return;
  }

  const graceDeadline = Date.now() + 500;
  await Promise.race([waitForExit, new Promise<void>((r) => setTimeout(r, 500))]);

  // If the direct child exited early, poll the process group until either all
  // descendants exit (ESRCH) or the SIGTERM grace period expires.
  while (Date.now() < graceDeadline) {
    if (signalPosixProcessGroup(pid, 0) === 'esrch') {
      return;
    }
    await new Promise<void>((r) =>
      setTimeout(r, Math.min(20, Math.max(1, graceDeadline - Date.now()))),
    );
  }

  if (signalPosixProcessGroup(pid, 0) === 'esrch') {
    return;
  }

  if (signalPosixProcessGroup(pid, 'SIGKILL') === 'esrch') {
    return;
  }

  await Promise.race([waitForExit, new Promise<void>((r) => setTimeout(r, 1_000))]);
}

export interface RunSemanticSubprocessOptions {
  request: SemanticSubprocessRequest;
  signal?: AbortSignal;
  /** Internal override for deterministic subprocess security/reliability tests. */
  commandOverride?: { command: string; args: string[] };
  /** Internal override for environment testing. */
  baseEnv?: NodeJS.ProcessEnv;
}

export async function runSemanticSubprocess(
  options: RunSemanticSubprocessOptions,
): Promise<SemanticSubprocessResponse> {
  if (options.signal?.aborted) {
    throw new SemanticSubprocessError(
      'SEMANTIC_CANCELLED',
      'Semantic analysis cancelled before subprocess spawn',
      false,
    );
  }

  const validatedRequest = SemanticSubprocessRequestSchema.parse(options.request);
  const { limits } = validatedRequest;
  const serializedInput = JSON.stringify(validatedRequest);
  const inputByteLength = Buffer.byteLength(serializedInput, 'utf8');
  if (inputByteLength > MAX_SEMANTIC_STDIN_BYTES) {
    throw new SemanticSubprocessError(
      'SEMANTIC_INPUT_TOO_LARGE',
      `Serialized semantic request size ${inputByteLength} exceeds limit ${MAX_SEMANTIC_STDIN_BYTES}`,
      false,
    );
  }
  const sanitizedEnv = buildSanitizedSemanticEnv(options.baseEnv);

  const cmd = options.commandOverride ?? resolveDefaultWorkerCommand(limits.maxOldSpaceMb);
  const restrictedCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-semantic-'));

  try {
    const child = spawn(cmd.command, cmd.args, {
      cwd: restrictedCwd,
      env: sanitizedEnv,
      shell: false,
      // On POSIX, create a dedicated process group (pgid === child.pid) so process-tree
      // termination via `-pid` reaches all descendants. Keep `detached: false` on Windows
      // where `taskkill /T` handles trees and `windowsHide` suppresses console windows.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const result = await new Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }>(
      (resolve, reject) => {
        const stdoutChunks: Buffer[] = [];
        let stdoutBytes = 0;
        const stderrChunks: Buffer[] = [];
        let stderrBytes = 0;
        let settled = false;
        let timedOut = false;
        let cancelled = false;
        let outputLimitExceeded = false;

        const failWithCleanup = (err: SemanticSubprocessError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          void terminateProcessTree(child)
            .catch((termErr: unknown) => {
              const detail = termErr instanceof Error ? termErr.message : String(termErr);
              if (err.cause === undefined) {
                err.cause = termErr;
              }
              process.emitWarning(
                `Failed to terminate semantic subprocess tree: ${detail}`,
                'SemanticSubprocessCleanupWarning',
              );
            })
            .finally(() => reject(err));
        };

        const onAbort = () => {
          cancelled = true;
          failWithCleanup(
            new SemanticSubprocessError(
              'SEMANTIC_CANCELLED',
              'Semantic analysis subprocess cancelled by caller',
              false,
            ),
          );
        };

        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          failWithCleanup(
            new SemanticSubprocessError(
              'SEMANTIC_TIMEOUT',
              `Semantic subprocess exceeded timeout of ${limits.projectTimeoutMs}ms`,
              true,
            ),
          );
        }, limits.projectTimeoutMs);

        child.on('error', (spawnErr) => {
          failWithCleanup(
            new SemanticSubprocessError(
              'SEMANTIC_SPAWN_FAILED',
              `Failed to spawn semantic subprocess: ${spawnErr.message}`,
              false,
            ),
          );
        });

        child.stdout.on('data', (chunk: Buffer) => {
          if (settled) return;
          stdoutBytes += chunk.byteLength;
          if (stdoutBytes > limits.maxStdoutBytes) {
            outputLimitExceeded = true;
            failWithCleanup(
              new SemanticSubprocessError(
                'SEMANTIC_OUTPUT_LIMIT_EXCEEDED',
                `Semantic subprocess stdout exceeded limit of ${limits.maxStdoutBytes} bytes`,
                false,
              ),
            );
            return;
          }
          stdoutChunks.push(chunk);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          if (settled) return;
          const remaining = limits.maxStderrBytes - stderrBytes;
          if (remaining > 0) {
            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
            stderrChunks.push(slice);
            stderrBytes += slice.byteLength;
          }
        });

        child.stdin.on('error', () => {
          // Ignore EPIPE when child terminates early
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);

          if (timedOut || cancelled || outputLimitExceeded) {
            return;
          }

          resolve({
            stdout: Buffer.concat(stdoutChunks, stdoutBytes),
            stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
            exitCode: code,
          });
        });

        child.stdin.end(serializedInput, 'utf8');
      },
    );

    if (result.exitCode !== 0) {
      const lowerStderr = result.stderr.toLowerCase();
      if (lowerStderr.includes('heap out of memory') || lowerStderr.includes('allocation failed')) {
        throw new SemanticSubprocessError(
          'SEMANTIC_OOM',
          `Semantic subprocess ran out of memory: ${result.stderr.slice(0, 300)}`,
          false,
        );
      }
      throw new SemanticSubprocessError(
        'SEMANTIC_SUBPROCESS_FAILED',
        `Semantic subprocess exited with code ${result.exitCode ?? 'null'}: ${result.stderr.slice(0, 300)}`,
        false,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(result.stdout.toString('utf8')) as unknown;
    } catch {
      throw new SemanticSubprocessError(
        'SEMANTIC_INVALID_RESPONSE',
        'Semantic subprocess stdout is not valid JSON',
        false,
      );
    }

    const validated = SemanticSubprocessResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new SemanticSubprocessError(
        'SEMANTIC_INVALID_RESPONSE',
        'Semantic subprocess response failed contract validation',
        false,
      );
    }

    if (
      validated.data.versionInfo.semanticVersionHash !==
      validatedRequest.expectedSemanticVersionHash
    ) {
      throw new SemanticSubprocessError(
        'SEMANTIC_VERSION_MISMATCH',
        'Semantic subprocess version hash did not match expected pin',
        false,
      );
    }

    return validated.data;
  } finally {
    await fs.rm(restrictedCwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}
