import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';

export class GitExecutionError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = 'GitExecutionError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface GitExecOptions {
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  allowLocalFileForTesting?: boolean;
  signal?: AbortSignal;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export interface GitExecBufferResult {
  stdout: Buffer;
  stderr: string;
}

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_LFS_SKIP_SMUDGE: '1',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };

  if (process.platform === 'win32') {
    if (process.env['SYSTEMROOT']) env['SYSTEMROOT'] = process.env['SYSTEMROOT'];
    if (process.env['COMSPEC']) env['COMSPEC'] = process.env['COMSPEC'];
    if (process.env['WINDIR']) env['WINDIR'] = process.env['WINDIR'];
    if (process.env['TEMP']) env['TEMP'] = process.env['TEMP'];
    if (process.env['TMP']) env['TMP'] = process.env['TMP'];
  }

  return env;
}

export function buildHardenedGitConfigArgs(allowLocalFileForTesting = false): string[] {
  return [
    '-c',
    `protocol.file.allow=${allowLocalFileForTesting ? 'always' : 'never'}`,
    '-c',
    'protocol.ext.allow=never',
    '-c',
    `core.hooksPath=${NULL_DEVICE}`,
    '-c',
    'submodule.recurse=false',
    '-c',
    'http.followRedirects=false',
    '-c',
    'credential.helper=',
    '-c',
    'filter.lfs.smudge=',
    '-c',
    'filter.lfs.process=',
  ];
}

export function isPrivateOrReservedIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const a = parts[0]!;
    const b = parts[1]!;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase();
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
    if (
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true; // Link-local fe80::/10
    }
    if (normalized.startsWith('::ffff:')) {
      return isPrivateOrReservedIp(normalized.slice(7));
    }
    return false;
  }

  return true;
}

/**
 * Performs pre-flight validation and DNS resolution check on a repository remote URL.
 * Note: Subject to DNS rebinding (TOCTOU) unless enforced by container/OS egress rules.
 */
export async function assertSafeGitRemoteUrl(
  remoteUrl: string,
  lookup: typeof dns.lookup = dns.lookup,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    throw new GitExecutionError('UNSAFE_REMOTE_URL', 'Malformed remote repository URL', false);
  }

  if (parsed.protocol !== 'https:') {
    throw new GitExecutionError('UNSAFE_PROTOCOL', 'Only HTTPS remote URLs are allowed', false);
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    throw new GitExecutionError(
      'UNSAFE_REMOTE_URL',
      'Remote URL must not include credentials or custom ports',
      false,
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'github.com') {
    throw new GitExecutionError(
      'UNSUPPORTED_HOST',
      `Unsupported remote host for Git fetch: ${host}`,
      false,
    );
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch (err) {
    throw new GitExecutionError(
      'DNS_RESOLUTION_FAILED',
      `Failed to resolve host ${host}: ${err instanceof Error ? err.message : 'unknown error'}`,
      true,
    );
  }

  if (addresses.length === 0) {
    throw new GitExecutionError('DNS_RESOLUTION_FAILED', `No DNS records for ${host}`, true);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new GitExecutionError(
        'SSRF_IP_BLOCKED',
        `Resolved IP address for ${host} is in a private or reserved range`,
        false,
      );
    }
  }
}

/**
 * Executes `git` with `shell: false`, hardened config flags, sanitized environment,
 * explicit timeout, and bounded output capture.
 */
export async function execGitBuffer(
  args: string[],
  options: GitExecOptions,
): Promise<GitExecBufferResult> {
  const fullArgs = [...buildHardenedGitConfigArgs(options.allowLocalFileForTesting), ...args];

  return new Promise<GitExecBufferResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new GitExecutionError('GIT_ABORTED', 'Git operation aborted before start', true));
      return;
    }

    const child = spawn('git', fullArgs, {
      cwd: options.cwd,
      env: buildSanitizedGitEnv(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const onAbort = () => {
      finishError(
        new GitExecutionError(
          'GIT_ABORTED',
          'Git operation aborted due to lost worker lease',
          true,
        ),
      );
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const finishError = (err: GitExecutionError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (!child.killed) {
        child.kill('SIGKILL');
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      finishError(
        new GitExecutionError(
          'GIT_TIMEOUT',
          `Git command timed out after ${options.timeoutMs}ms`,
          true,
        ),
      );
    }, options.timeoutMs);

    const handleChunk = (target: Buffer[], chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > options.maxOutputBytes) {
        finishError(
          new GitExecutionError(
            'GIT_OUTPUT_LIMIT_EXCEEDED',
            `Git command output exceeded limit of ${options.maxOutputBytes} bytes`,
            false,
          ),
        );
        return;
      }
      target.push(chunk);
    };

    child.stdout.on('data', (chunk: Buffer) => handleChunk(stdoutChunks, chunk));
    child.stderr.on('data', (chunk: Buffer) => handleChunk(stderrChunks, chunk));

    child.on('error', (err) => {
      finishError(
        new GitExecutionError('GIT_SPAWN_ERROR', `Failed to execute git: ${err.message}`, true),
      );
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);

      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks).toString('utf8');

      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      const safeStderr = stderr.trim().slice(0, 400);
      const safeStdout = stdout.toString('utf8').trim().slice(0, 200);
      const detail = safeStderr || safeStdout || 'no output';
      const isTransient =
        /timed out|could not resolve host|connection reset|502|503|504|temporarily unavailable/i.test(
          safeStderr,
        );
      reject(
        new GitExecutionError(
          'GIT_COMMAND_FAILED',
          `Git (${args[0] ?? 'unknown'}) exited with code ${code ?? 'unknown'}: ${detail}`,
          isTransient,
        ),
      );
    });
  });
}

export async function execGit(args: string[], options: GitExecOptions): Promise<GitExecResult> {
  const res = await execGitBuffer(args, options);
  return {
    stdout: res.stdout.toString('utf8'),
    stderr: res.stderr,
  };
}
