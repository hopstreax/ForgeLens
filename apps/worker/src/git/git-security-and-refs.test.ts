import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertSafeGitRemoteUrl,
  buildHardenedGitConfigArgs,
  buildSanitizedGitEnv,
  execGit,
  GitExecutionError,
  isPrivateOrReservedIp,
} from './git-exec.js';
import { resolveGitRef, validateRequestedRefForResolution } from './ref-resolver.js';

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

describe('Git execution security', () => {
  it('builds a sanitized environment without inheriting sensitive variables', () => {
    const prevDb = process.env['DATABASE_URL'];
    process.env['DATABASE_URL'] = 'postgres://secret';
    try {
      const env = buildSanitizedGitEnv();
      expect(env['DATABASE_URL']).toBeUndefined();
      expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
      expect(env['GIT_CONFIG_NOSYSTEM']).toBe('1');
      expect(env['GIT_LFS_SKIP_SMUDGE']).toBe('1');
      expect(env['GIT_ASKPASS']).toBe('');
    } finally {
      if (prevDb === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = prevDb;
    }
  });

  it('includes hardened config flags disabling unsafe protocols, hooks, submodules, redirects, and LFS', () => {
    const args = buildHardenedGitConfigArgs(false);
    expect(args).toContain('protocol.file.allow=never');
    expect(args).toContain('protocol.ext.allow=never');
    expect(args).toContain('submodule.recurse=false');
    expect(args).toContain('http.followRedirects=false');
    expect(args).toContain('credential.helper=');
    expect(args).toContain('filter.lfs.smudge=');
  });

  it('blocks private, loopback, link-local, and reserved IPs while allowing public GitHub IPs', async () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.5.4')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('140.82.121.4')).toBe(false);

    await expect(assertSafeGitRemoteUrl('http://github.com/forgelens/core')).rejects.toThrow(
      'Only HTTPS remote URLs are allowed',
    );
    await expect(
      assertSafeGitRemoteUrl('https://user:pass@github.com/forgelens/core'),
    ).rejects.toThrow('Remote URL must not include credentials or custom ports');
    await expect(assertSafeGitRemoteUrl('https://gitlab.com/forgelens/core')).rejects.toThrow(
      'Unsupported remote host',
    );
    await expect(
      assertSafeGitRemoteUrl('https://github.com/forgelens/core', (async () => [
        { address: '127.0.0.1', family: 4 },
      ]) as never),
    ).rejects.toThrow('private or reserved range');
    await expect(
      assertSafeGitRemoteUrl('https://github.com/forgelens/core', (async () => [
        { address: '140.82.121.4', family: 4 },
      ]) as never),
    ).resolves.toBeUndefined();
  });

  it('rejects ref values resembling Git options or revision expressions', () => {
    for (const bad of [
      '-u/evil',
      '--upload-pack=evil',
      'HEAD~1',
      'HEAD^2',
      'main..dev',
      'main@{0}',
      'refs/*',
      'main with space',
      'main\n',
      '/leading',
      'trailing/',
    ]) {
      expect(() => validateRequestedRefForResolution(bad)).toThrow(GitExecutionError);
    }
  });

  it('rejects file:// protocol when allowLocalFileForTesting is false and enforces output bounds', async () => {
    await expect(
      execGit(['ls-remote', '--heads', '--', 'file:///nonexistent'], {
        timeoutMs: 5000,
        maxOutputBytes: 1024 * 1024,
        allowLocalFileForTesting: false,
      }),
    ).rejects.toThrow(GitExecutionError);

    // Output limit check
    await expect(
      execGit(['--help'], {
        timeoutMs: 5000,
        maxOutputBytes: 10,
      }),
    ).rejects.toThrow('exceeded limit');
  });
});

describe('Git reference resolution (deterministic local bare repository)', () => {
  let tmpRoot: string;
  let bareUrl: string;
  let commit1Sha: string;
  let commit2Sha: string;
  let annotatedTagObjectSha: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-ref-test-'));
    const workDir = path.join(tmpRoot, 'work');
    const bareDir = path.join(tmpRoot, 'remote.git');
    await fs.mkdir(workDir);

    await runRawGit(['init', '-b', 'main'], workDir);
    await fs.writeFile(path.join(workDir, 'README.md'), 'v1\n', 'utf8');
    await runRawGit(['add', 'README.md'], workDir);
    await runRawGit(['commit', '-m', 'Initial commit'], workDir);
    commit1Sha = await runRawGit(['rev-parse', 'HEAD'], workDir);

    await runRawGit(['tag', 'v1.0.0-light'], workDir);
    await runRawGit(['tag', '-a', 'v1.0.0-annotated', '-m', 'Annotated release'], workDir);
    annotatedTagObjectSha = await runRawGit(['rev-parse', 'refs/tags/v1.0.0-annotated'], workDir);

    await fs.writeFile(path.join(workDir, 'README.md'), 'v2\n', 'utf8');
    await runRawGit(['add', 'README.md'], workDir);
    await runRawGit(['commit', '-m', 'Second commit'], workDir);
    commit2Sha = await runRawGit(['rev-parse', 'HEAD'], workDir);

    // Create a branch/tag name collision named "release"
    await runRawGit(['branch', 'release', commit2Sha], workDir);
    await runRawGit(['tag', 'release', commit1Sha], workDir);

    await runRawGit(['clone', '--bare', workDir, bareDir]);
    bareUrl = pathToFileURL(bareDir).href;
  }, 30_000);

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const testExecOpts = {
    timeoutMs: 10_000,
    maxOutputBytes: 1024 * 1024,
    allowLocalFileForTesting: true,
  };

  it('resolves an existing branch to its exact commit SHA', async () => {
    const res = await resolveGitRef(bareUrl, 'main', testExecOpts);
    expect(res).toEqual({
      commitSha: commit2Sha,
      refType: 'branch',
      resolvedRef: 'refs/heads/main',
    });
  });

  it('resolves a lightweight tag to its exact commit SHA', async () => {
    const res = await resolveGitRef(bareUrl, 'v1.0.0-light', testExecOpts);
    expect(res).toEqual({
      commitSha: commit1Sha,
      refType: 'tag',
      resolvedRef: 'refs/tags/v1.0.0-light',
    });
  });

  it('resolves an annotated tag to the peeled commit SHA rather than the tag object SHA', async () => {
    expect(annotatedTagObjectSha).not.toBe(commit1Sha);
    const res = await resolveGitRef(bareUrl, 'v1.0.0-annotated', testExecOpts);
    expect(res.commitSha).toBe(commit1Sha);
    expect(res.commitSha).not.toBe(annotatedTagObjectSha);
    expect(res.refType).toBe('tag');
  });

  it('fails clearly on missing references', async () => {
    await expect(resolveGitRef(bareUrl, 'nonexistent-branch', testExecOpts)).rejects.toThrow(
      'was not found',
    );
  });

  it('rejects branch/tag name collisions unless explicitly qualified', async () => {
    await expect(resolveGitRef(bareUrl, 'release', testExecOpts)).rejects.toThrow(
      'matches both a branch and a tag',
    );

    const branchRes = await resolveGitRef(bareUrl, 'refs/heads/release', testExecOpts);
    expect(branchRes.commitSha).toBe(commit2Sha);

    const tagRes = await resolveGitRef(bareUrl, 'refs/tags/release', testExecOpts);
    expect(tagRes.commitSha).toBe(commit1Sha);
  });
});
