import fs from 'node:fs/promises';
import path from 'node:path';
import { COMMIT_SHA_REGEX } from '@forgelens/contracts';
import { execGit, GitExecutionError, type GitExecOptions } from './git-exec.js';

export interface SnapshotVerificationResult {
  objectFormat: string;
  sizeBytes: number;
}

export interface EnsureSnapshotResult {
  storageKey: string;
  objectFormat: string;
  sizeBytes: number;
  reused: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function buildSnapshotStorageKey(repositoryId: string, commitSha: string): string {
  if (!UUID_REGEX.test(repositoryId)) {
    throw new GitExecutionError(
      'INVALID_REPOSITORY_ID',
      'Invalid repository ID for snapshot',
      false,
    );
  }
  if (!COMMIT_SHA_REGEX.test(commitSha)) {
    throw new GitExecutionError('INVALID_COMMIT_SHA', 'Invalid commit SHA for snapshot', false);
  }
  return `repos/${repositoryId}/${commitSha}.git`;
}

export function resolveSnapshotPath(storageDir: string, storageKey: string): string {
  const root = path.resolve(storageDir);
  const resolved = path.resolve(root, storageKey);
  if (!resolved.startsWith(root + path.sep)) {
    throw new GitExecutionError('INVALID_STORAGE_KEY', 'Snapshot path escapes storage root', false);
  }
  return resolved;
}

export async function getDirectorySizeBytes(dirPath: string): Promise<number> {
  let total = 0;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await getDirectorySizeBytes(full);
    } else if (entry.isFile()) {
      const stat = await fs.stat(full);
      total += stat.size;
    }
  }
  return total;
}

/**
 * Verifies a bare Git repository contains the expected commit object, passes
 * `git fsck`, and is within the configured storage size budget.
 */
export async function verifyBareSnapshot(
  bareRepoPath: string,
  commitSha: string,
  execOptions: GitExecOptions,
  maxSnapshotBytes: number,
): Promise<SnapshotVerificationResult> {
  if (!COMMIT_SHA_REGEX.test(commitSha)) {
    throw new GitExecutionError('INVALID_COMMIT_SHA', 'Invalid commit SHA for verification', false);
  }

  try {
    const stat = await fs.stat(bareRepoPath);
    if (!stat.isDirectory()) {
      throw new GitExecutionError('CORRUPT_SNAPSHOT', 'Snapshot path is not a directory', false);
    }
  } catch (err) {
    if (err instanceof GitExecutionError) throw err;
    throw new GitExecutionError('SNAPSHOT_MISSING', 'Snapshot directory does not exist', false);
  }

  const typeRes = await execGit(['-C', bareRepoPath, 'cat-file', '-t', commitSha], execOptions);
  if (typeRes.stdout.trim() !== 'commit') {
    throw new GitExecutionError(
      'CORRUPT_SNAPSHOT',
      `Expected commit object for ${commitSha}, got ${typeRes.stdout.trim()}`,
      false,
    );
  }

  const revRes = await execGit(
    ['-C', bareRepoPath, 'rev-parse', '--verify', '--quiet', `${commitSha}^{commit}`],
    execOptions,
  );
  if (revRes.stdout.trim().toLowerCase() !== commitSha) {
    throw new GitExecutionError(
      'CORRUPT_SNAPSHOT',
      'Snapshot commit verification did not match expected SHA',
      false,
    );
  }

  await execGit(['-C', bareRepoPath, 'fsck', '--no-progress', '--connectivity-only'], execOptions);

  const sizeBytes = await getDirectorySizeBytes(bareRepoPath);
  if (sizeBytes > maxSnapshotBytes) {
    throw new GitExecutionError(
      'SNAPSHOT_TOO_LARGE',
      `Snapshot size (${sizeBytes} bytes) exceeds limit (${maxSnapshotBytes} bytes)`,
      false,
    );
  }

  return { objectFormat: 'sha1', sizeBytes };
}

/**
 * Fetches a specific commit SHA into an isolated temporary bare Git repository,
 * verifies its object database, and atomically publishes it to immutable storage.
 * Never replaces an already-verified snapshot.
 */
export async function ensureImmutableBareSnapshot(options: {
  storageDir: string;
  repositoryId: string;
  remoteUrl: string;
  commitSha: string;
  resolvedRef: string;
  execOptions: GitExecOptions;
  maxSnapshotBytes: number;
  existingVerifiedInDb: boolean;
}): Promise<EnsureSnapshotResult> {
  const storageKey = buildSnapshotStorageKey(options.repositoryId, options.commitSha);
  const targetPath = resolveSnapshotPath(options.storageDir, storageKey);

  // Check if target already exists on disk
  let targetExists = false;
  try {
    await fs.access(targetPath);
    targetExists = true;
  } catch {
    targetExists = false;
  }

  if (targetExists) {
    if (options.existingVerifiedInDb) {
      const verified = await verifyBareSnapshot(
        targetPath,
        options.commitSha,
        options.execOptions,
        options.maxSnapshotBytes,
      );
      return {
        storageKey,
        objectFormat: verified.objectFormat,
        sizeBytes: verified.sizeBytes,
        reused: true,
      };
    }

    // Unverified directory left on disk from an interrupted earlier attempt:
    // if it actually passes verification, reuse it; otherwise remove and re-fetch.
    try {
      const verified = await verifyBareSnapshot(
        targetPath,
        options.commitSha,
        options.execOptions,
        options.maxSnapshotBytes,
      );
      return {
        storageKey,
        objectFormat: verified.objectFormat,
        sizeBytes: verified.sizeBytes,
        reused: true,
      };
    } catch {
      await fs.rm(targetPath, { recursive: true, force: true });
    }
  }

  const tmpRoot = path.resolve(options.storageDir, '.tmp');
  await fs.mkdir(tmpRoot, { recursive: true });
  const tempWorkDir = await fs.mkdtemp(path.join(tmpRoot, 'fetch-'));
  const tempBareRepo = path.join(tempWorkDir, 'repo.git');

  try {
    await execGit(['init', '--bare', '--', tempBareRepo], options.execOptions);

    // Best-effort during-fetch directory size monitor (does not replace OS/container quotas)
    const fetchAbort = new AbortController();
    const onParentAbort = () => fetchAbort.abort(options.execOptions.signal?.reason);
    if (options.execOptions.signal?.aborted) {
      fetchAbort.abort(options.execOptions.signal.reason);
    } else {
      options.execOptions.signal?.addEventListener('abort', onParentAbort, { once: true });
    }

    let sizeExceeded = false;
    let sizeCheckInFlight = false;
    const sizeMonitor = setInterval(() => {
      if (sizeCheckInFlight || sizeExceeded) return;
      sizeCheckInFlight = true;
      void getDirectorySizeBytes(tempWorkDir)
        .then((bytes) => {
          if (bytes > options.maxSnapshotBytes) {
            sizeExceeded = true;
            fetchAbort.abort(new Error('Snapshot storage limit exceeded during fetch'));
          }
        })
        .catch(() => {})
        .finally(() => {
          sizeCheckInFlight = false;
        });
    }, 250);
    if (typeof sizeMonitor.unref === 'function') {
      sizeMonitor.unref();
    }

    const fetchExecOptions: GitExecOptions = {
      ...options.execOptions,
      signal: fetchAbort.signal,
    };

    try {
      // Fetch exact commitSha first; if remote disallows raw-SHA want and we have a ref,
      // fetch the ref into a temporary ref and strictly verify it still points to commitSha.
      try {
        await execGit(
          [
            '-C',
            tempBareRepo,
            'fetch',
            '--no-tags',
            '--depth=1',
            '--no-recurse-submodules',
            '--',
            options.remoteUrl,
            options.commitSha,
          ],
          fetchExecOptions,
        );
      } catch (fetchErr) {
        if (sizeExceeded) {
          throw new GitExecutionError(
            'SNAPSHOT_TOO_LARGE',
            `Snapshot exceeded limit (${options.maxSnapshotBytes} bytes) during fetch`,
            false,
          );
        }
        if (fetchAbort.signal.aborted || options.resolvedRef === options.commitSha) {
          throw fetchErr;
        }

        await execGit(
          [
            '-C',
            tempBareRepo,
            'fetch',
            '--no-tags',
            '--depth=1',
            '--no-recurse-submodules',
            '--',
            options.remoteUrl,
            `+${options.resolvedRef}:refs/forgelens/resolved`,
          ],
          fetchExecOptions,
        );

        const fetchedTip = await execGit(
          ['-C', tempBareRepo, 'rev-parse', '--verify', 'refs/forgelens/resolved^{commit}'],
          fetchExecOptions,
        );
        if (fetchedTip.stdout.trim().toLowerCase() !== options.commitSha) {
          throw new GitExecutionError(
            'REF_MOVED_DURING_FETCH',
            `Remote ref ${options.resolvedRef} moved from ${options.commitSha} to ${fetchedTip.stdout.trim()} during fetch`,
            true,
          );
        }
      }
    } finally {
      clearInterval(sizeMonitor);
      options.execOptions.signal?.removeEventListener('abort', onParentAbort);
    }

    const verified = await verifyBareSnapshot(
      tempBareRepo,
      options.commitSha,
      options.execOptions,
      options.maxSnapshotBytes,
    );

    await fs.mkdir(path.dirname(targetPath), { recursive: true });

    try {
      await fs.rename(tempBareRepo, targetPath);
      return {
        storageKey,
        objectFormat: verified.objectFormat,
        sizeBytes: verified.sizeBytes,
        reused: false,
      };
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'EPERM') {
        // Concurrent worker published the exact same immutable commit snapshot first
        const existingVerified = await verifyBareSnapshot(
          targetPath,
          options.commitSha,
          options.execOptions,
          options.maxSnapshotBytes,
        );
        return {
          storageKey,
          objectFormat: existingVerified.objectFormat,
          sizeBytes: existingVerified.sizeBytes,
          reused: true,
        };
      }
      throw renameErr;
    }
  } finally {
    await fs.rm(tempWorkDir, { recursive: true, force: true });
  }
}
