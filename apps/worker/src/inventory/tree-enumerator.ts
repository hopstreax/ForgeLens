import type { GitObjectType } from '@forgelens/contracts';
import { execGitBuffer, GitExecutionError, type GitExecOptions } from '../git/git-exec.js';

export interface ParsedGitTreeEntry {
  path: string;
  objectSha: string;
  objectType: GitObjectType;
  fileMode: string;
  sizeBytes: number | null;
  isExecutable: boolean;
}

const VALID_MODES = new Set(['100644', '100755', '120000', '160000']);
const META_REGEX = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40,64}) +(-|[0-9]+)$/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function escapePathForLog(filePath: string): string {
  return JSON.stringify(filePath);
}

/**
 * Validates a raw repository-relative POSIX path from Git without normalizing away
 * its identity. Preserves spaces, tabs, newlines, and backslashes while rejecting
 * absolute paths, NUL bytes, and `.` / `..` traversal segments.
 */
export function validateGitTreePath(rawBytes: Buffer): string {
  let decoded: string;
  try {
    decoded = utf8Decoder.decode(rawBytes);
  } catch {
    throw new GitExecutionError(
      'INVALID_UTF8_PATH',
      'Git tree entry contains invalid UTF-8 path bytes',
      false,
    );
  }

  if (decoded.length === 0) {
    throw new GitExecutionError('MALFORMED_GIT_TREE_ENTRY', 'Git tree entry has empty path', false);
  }
  if (decoded.includes('\0')) {
    throw new GitExecutionError('INVALID_GIT_PATH', 'Git tree entry path contains NUL byte', false);
  }
  if (decoded.startsWith('/')) {
    throw new GitExecutionError(
      'UNSAFE_GIT_PATH',
      `Absolute path is not allowed in Git tree: ${escapePathForLog(decoded)}`,
      false,
    );
  }

  const segments = decoded.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new GitExecutionError(
        'UNSAFE_GIT_PATH',
        `Unsafe or traversal path segment in Git tree: ${escapePathForLog(decoded)}`,
        false,
      );
    }
  }

  return decoded;
}

/**
 * Parses NUL-delimited `git ls-tree -r -l -z` raw Buffer output without splitting
 * paths on whitespace.
 */
export function parseGitLsTreeBuffer(
  stdout: Buffer,
  options: { maxFiles: number },
): ParsedGitTreeEntry[] {
  const entries: ParsedGitTreeEntry[] = [];
  let offset = 0;

  while (offset < stdout.length) {
    const nulIdx = stdout.indexOf(0x00, offset);
    if (nulIdx === -1) {
      // Non-empty trailing bytes without terminating NUL indicates truncated/malformed output
      if (offset < stdout.length) {
        throw new GitExecutionError(
          'MALFORMED_GIT_TREE_OUTPUT',
          'Unterminated record in NUL-delimited git ls-tree output',
          false,
        );
      }
      break;
    }

    const record = stdout.subarray(offset, nulIdx);
    offset = nulIdx + 1;

    if (record.length === 0) {
      continue;
    }

    const tabIdx = record.indexOf(0x09);
    if (tabIdx === -1) {
      throw new GitExecutionError(
        'MALFORMED_GIT_TREE_ENTRY',
        'Missing tab separator in git ls-tree record',
        false,
      );
    }

    const metaStr = record.subarray(0, tabIdx).toString('ascii');
    const pathBuf = record.subarray(tabIdx + 1);

    const match = META_REGEX.exec(metaStr);
    if (!match) {
      throw new GitExecutionError(
        'MALFORMED_GIT_TREE_ENTRY',
        `Malformed git ls-tree metadata: ${metaStr.slice(0, 120)}`,
        false,
      );
    }

    const fileMode = match[1]!;
    const rawType = match[2]!;
    const objectSha = match[3]!;
    const rawSize = match[4]!;

    if (!VALID_MODES.has(fileMode)) {
      throw new GitExecutionError(
        'UNSUPPORTED_GIT_FILE_MODE',
        `Unsupported Git tree entry mode: ${fileMode}`,
        false,
      );
    }

    let sizeBytes: number | null = null;
    if (rawSize !== '-') {
      const parsedSize = Number(rawSize);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
        throw new GitExecutionError(
          'MALFORMED_GIT_TREE_ENTRY',
          `Invalid blob size in git ls-tree: ${rawSize}`,
          false,
        );
      }
      sizeBytes = parsedSize;
    }

    const filePath = validateGitTreePath(pathBuf);

    entries.push({
      path: filePath,
      objectSha,
      objectType: rawType === 'commit' ? 'COMMIT' : 'BLOB',
      fileMode,
      sizeBytes,
      isExecutable: fileMode === '100755',
    });

    if (entries.length > options.maxFiles) {
      throw new GitExecutionError(
        'INVENTORY_FILE_LIMIT_EXCEEDED',
        `Discovered file count exceeded maximum limit of ${options.maxFiles}`,
        false,
      );
    }
  }

  return entries;
}

/**
 * Enumerates the complete tree of an immutable commit SHA from a bare Git
 * repository without checking out any files.
 */
export async function enumerateGitTree(
  bareRepoPath: string,
  commitSha: string,
  options: {
    maxFiles: number;
    maxTreeOutputBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  },
): Promise<ParsedGitTreeEntry[]> {
  const execOpts: GitExecOptions = {
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxTreeOutputBytes,
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const { stdout } = await execGitBuffer(
    ['-C', bareRepoPath, 'ls-tree', '-r', '-l', '-z', commitSha],
    execOpts,
  );

  return parseGitLsTreeBuffer(stdout, { maxFiles: options.maxFiles });
}
