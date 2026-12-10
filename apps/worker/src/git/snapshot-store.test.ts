import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildSnapshotStorageKey,
  ensureImmutableBareSnapshot,
  resolveSnapshotPath,
  verifyBareSnapshot,
} from './snapshot-store.js';

const execFileAsync = promisify(execFile);

async function runRawGit(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'ForgeLens Test',
      GIT_AUTHOR_EMAIL: 'test@forgelens.dev',
      GIT_COMMITTER_NAME: 'ForgeLens Test',
      GIT_COMMITTER_EMAIL: 'test@forgelens.dev',
    },
  });
  return stdout.trim();
}

describe('Immutable bare snapshot storage', () => {
  let tmpRoot: string;
  let storageDir: string;
  let bareRemoteUrl: string;
  let commit1Sha: string;
  let commit2Sha: string;
  const repoId = '11111111-1111-4111-8111-111111111111';

  const testExecOpts = {
    timeoutMs: 15_000,
    maxOutputBytes: 2 * 1024 * 1024,
    allowLocalFileForTesting: true,
  };

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-snap-test-'));
    storageDir = path.join(tmpRoot, 'snapshots');
    const workDir = path.join(tmpRoot, 'work');
    const bareDir = path.join(tmpRoot, 'remote.git');
    await fs.mkdir(workDir);

    await runRawGit(['init', '-b', 'main'], workDir);
    await fs.writeFile(path.join(workDir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    await runRawGit(['add', 'index.ts'], workDir);
    await runRawGit(['commit', '-m', 'Commit 1'], workDir);
    commit1Sha = await runRawGit(['rev-parse', 'HEAD'], workDir);

    await fs.writeFile(path.join(workDir, 'index.ts'), 'export const v = 2;\n', 'utf8');
    await runRawGit(['add', 'index.ts'], workDir);
    await runRawGit(['commit', '-m', 'Commit 2'], workDir);
    commit2Sha = await runRawGit(['rev-parse', 'HEAD'], workDir);

    await runRawGit(['clone', '--bare', workDir, bareDir]);
    bareRemoteUrl = pathToFileURL(bareDir).href;
  }, 30_000);

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('fetches commit into a bare repository, verifies it, and reuses on repeated ingestion', async () => {
    const first = await ensureImmutableBareSnapshot({
      storageDir,
      repositoryId: repoId,
      remoteUrl: bareRemoteUrl,
      commitSha: commit2Sha,
      resolvedRef: 'refs/heads/main',
      execOptions: testExecOpts,
      maxSnapshotBytes: 50 * 1024 * 1024,
      existingVerifiedInDb: false,
    });

    expect(first.reused).toBe(false);
    expect(first.storageKey).toBe(buildSnapshotStorageKey(repoId, commit2Sha));

    // Bare repository must not have checked-out working tree files
    const targetPath = resolveSnapshotPath(storageDir, first.storageKey);
    const entries = await fs.readdir(targetPath);
    expect(entries).not.toContain('index.ts');
    expect(entries).toContain('objects');

    // Repeated call reuses verified snapshot
    const second = await ensureImmutableBareSnapshot({
      storageDir,
      repositoryId: repoId,
      remoteUrl: bareRemoteUrl,
      commitSha: commit2Sha,
      resolvedRef: 'refs/heads/main',
      execOptions: testExecOpts,
      maxSnapshotBytes: 50 * 1024 * 1024,
      existingVerifiedInDb: true,
    });
    expect(second.reused).toBe(true);
    expect(second.storageKey).toBe(first.storageKey);
  });

  it('handles concurrent snapshot creation safely without corruption', async () => {
    const raceRepoId = '22222222-2222-4222-8222-222222222222';
    const [a, b] = await Promise.all([
      ensureImmutableBareSnapshot({
        storageDir,
        repositoryId: raceRepoId,
        remoteUrl: bareRemoteUrl,
        commitSha: commit2Sha,
        resolvedRef: 'refs/heads/main',
        execOptions: testExecOpts,
        maxSnapshotBytes: 50 * 1024 * 1024,
        existingVerifiedInDb: false,
      }),
      ensureImmutableBareSnapshot({
        storageDir,
        repositoryId: raceRepoId,
        remoteUrl: bareRemoteUrl,
        commitSha: commit2Sha,
        resolvedRef: 'refs/heads/main',
        execOptions: testExecOpts,
        maxSnapshotBytes: 50 * 1024 * 1024,
        existingVerifiedInDb: false,
      }),
    ]);

    expect(a.storageKey).toBe(b.storageKey);
    expect([a.reused, b.reused].sort()).toEqual([false, true]);
  });

  it('rejects fetch if branch moved to a different commit SHA after resolution', async () => {
    const movedRepoId = '33333333-3333-4333-8333-333333333333';
    // Simulate a branch force-push where oldSha is no longer in the remote and main moved to commit2Sha
    const oldSha = 'f'.repeat(40);

    await expect(
      ensureImmutableBareSnapshot({
        storageDir,
        repositoryId: movedRepoId,
        remoteUrl: bareRemoteUrl,
        commitSha: oldSha,
        resolvedRef: 'refs/heads/main',
        execOptions: testExecOpts,
        maxSnapshotBytes: 50 * 1024 * 1024,
        existingVerifiedInDb: false,
      }),
    ).rejects.toThrow('moved from');

    // Temporary workspace must be cleaned up after failure
    const tmpEntries = await fs.readdir(path.join(storageDir, '.tmp'));
    expect(tmpEntries).toHaveLength(0);
  });

  it('rejects corrupt or missing snapshots during verification', async () => {
    const missingPath = path.join(storageDir, 'repos', repoId, `${'0'.repeat(40)}.git`);
    await expect(
      verifyBareSnapshot(missingPath, '0'.repeat(40), testExecOpts, 50 * 1024 * 1024),
    ).rejects.toThrow('does not exist');
  });

  it('recovers when snapshot was published on disk before DB verification and refuses corrupt verified snapshot', async () => {
    const crashRepoId = '44444444-4444-4444-8444-444444444444';
    // 1. Snapshot published on disk, but DB has not yet marked it VERIFIED
    const first = await ensureImmutableBareSnapshot({
      storageDir,
      repositoryId: crashRepoId,
      remoteUrl: bareRemoteUrl,
      commitSha: commit2Sha,
      resolvedRef: 'refs/heads/main',
      execOptions: testExecOpts,
      maxSnapshotBytes: 50 * 1024 * 1024,
      existingVerifiedInDb: false,
    });
    expect(first.reused).toBe(false);

    // 2. Subsequent execution with existingVerifiedInDb=false detects, verifies, and reuses it
    const recovered = await ensureImmutableBareSnapshot({
      storageDir,
      repositoryId: crashRepoId,
      remoteUrl: bareRemoteUrl,
      commitSha: commit2Sha,
      resolvedRef: 'refs/heads/main',
      execOptions: testExecOpts,
      maxSnapshotBytes: 50 * 1024 * 1024,
      existingVerifiedInDb: false,
    });
    expect(recovered.reused).toBe(true);

    // 3. Corrupt the bare snapshot on disk; if existingVerifiedInDb=true, must fail loudly (never silently reuse)
    const targetPath = resolveSnapshotPath(storageDir, first.storageKey);
    await fs.rm(path.join(targetPath, 'objects'), { recursive: true, force: true });
    await expect(
      ensureImmutableBareSnapshot({
        storageDir,
        repositoryId: crashRepoId,
        remoteUrl: bareRemoteUrl,
        commitSha: commit2Sha,
        resolvedRef: 'refs/heads/main',
        execOptions: testExecOpts,
        maxSnapshotBytes: 50 * 1024 * 1024,
        existingVerifiedInDb: true,
      }),
    ).rejects.toThrow();
  });
});
