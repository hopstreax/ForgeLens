import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitExecutionError } from '../git/git-exec.js';
import { parseCatFileBatchChunks, readGitBlobsBatch } from './git-blob-reader.js';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('parseCatFileBatchChunks', () => {
  it('parses multiple objects and empty blobs across arbitrary 1-byte chunks', () => {
    const body1 = Buffer.from('export const a = 1;\n', 'utf8');
    const body2 = Buffer.alloc(0);
    const full = Buffer.concat([
      Buffer.from(`${SHA_1} blob ${body1.length}\n`, 'utf8'),
      body1,
      Buffer.from('\n', 'utf8'),
      Buffer.from(`${SHA_2} blob ${body2.length}\n`, 'utf8'),
      body2,
      Buffer.from('\n', 'utf8'),
    ]);

    // Split into 3-byte chunks to ensure framing never assumes 1 chunk = 1 object
    const chunks: Buffer[] = [];
    for (let i = 0; i < full.length; i += 3) {
      chunks.push(full.subarray(i, i + 3));
    }

    const res = parseCatFileBatchChunks(chunks, [SHA_1, SHA_2], {
      maxBlobBytes: 1024,
      maxTotalBytes: 2048,
    });
    expect(res).toEqual([
      { objectSha: SHA_1, sizeBytes: body1.length, content: 'export const a = 1;\n' },
      { objectSha: SHA_2, sizeBytes: 0, content: '' },
    ]);
  });

  it('rejects missing objects, malformed headers, truncated output, missing delimiters, and invalid UTF-8', () => {
    const limits = { maxBlobBytes: 1024, maxTotalBytes: 2048 };

    expect(() =>
      parseCatFileBatchChunks([Buffer.from(`${SHA_1} missing\n`)], [SHA_1], limits),
    ).toThrow(/missing/i);
    expect(() => parseCatFileBatchChunks([Buffer.from('bad header\n')], [SHA_1], limits)).toThrow(
      /malformed/i,
    );
    expect(() =>
      parseCatFileBatchChunks([Buffer.from(`${SHA_1} blob 10\nabc`)], [SHA_1], limits),
    ).toThrow(/ended before all objects/i);
    expect(() =>
      parseCatFileBatchChunks([Buffer.from(`${SHA_1} blob 3\nabcX`)], [SHA_1], limits),
    ).toThrow(/delimiter/i);
    expect(() =>
      parseCatFileBatchChunks(
        [
          Buffer.concat([
            Buffer.from(`${SHA_1} blob 2\n`),
            Buffer.from([0xff, 0xfe]),
            Buffer.from('\n'),
          ]),
        ],
        [SHA_1],
        limits,
      ),
    ).toThrow(/UTF-8/i);
  });

  it('enforces individual blob size and aggregate batch size limits', () => {
    const body = Buffer.from('x'.repeat(20), 'utf8');
    const payload = Buffer.concat([
      Buffer.from(`${SHA_1} blob ${body.length}\n`),
      body,
      Buffer.from('\n'),
    ]);

    expect(() =>
      parseCatFileBatchChunks([payload], [SHA_1], { maxBlobBytes: 10, maxTotalBytes: 100 }),
    ).toThrow(/maxBlobBytes/i);

    const payload2 = Buffer.concat([
      payload,
      Buffer.from(`${SHA_2} blob ${body.length}\n`),
      body,
      Buffer.from('\n'),
    ]);
    expect(() =>
      parseCatFileBatchChunks([payload2], [SHA_1, SHA_2], { maxBlobBytes: 50, maxTotalBytes: 30 }),
    ).toThrow(/maxTotalBytes/i);
  });
});

describe('readGitBlobsBatch', () => {
  it('reads verified blobs in deterministic input order from a local bare git repository', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'forgelens-blob-reader-'));
    tempDirs.push(dir);

    execFileSync('git', ['init', '--bare', dir]);
    const fileA = path.join(dir, 'a.txt');
    const fileB = path.join(dir, 'b.txt');
    writeFileSync(fileA, 'hello café 🚀\n', 'utf8');
    writeFileSync(fileB, '', 'utf8');

    const shaA = execFileSync('git', ['hash-object', '-w', fileA], { cwd: dir })
      .toString('utf8')
      .trim();
    const shaB = execFileSync('git', ['hash-object', '-w', fileB], { cwd: dir })
      .toString('utf8')
      .trim();

    const entries = await readGitBlobsBatch({
      repoPath: dir,
      objectShas: [shaB, shaA],
      maxBlobBytes: 1024,
      maxTotalBytes: 2048,
      timeoutMs: 5000,
    });

    expect(entries).toEqual([
      { objectSha: shaB, sizeBytes: 0, content: '' },
      {
        objectSha: shaA,
        sizeBytes: Buffer.byteLength('hello café 🚀\n', 'utf8'),
        content: 'hello café 🚀\n',
      },
    ]);
  });

  it('distinguishes timeout from explicit cancellation and reaps the child process', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'forgelens-blob-err-'));
    tempDirs.push(dir);

    await expect(
      readGitBlobsBatch({
        repoPath: dir,
        objectShas: [SHA_1],
        maxBlobBytes: 1024,
        maxTotalBytes: 2048,
        timeoutMs: 5000,
        command: [process.execPath, '-e', 'process.exit(2)'],
      }),
    ).rejects.toMatchObject({ code: 'GIT_BATCH_EXIT_ERROR' } satisfies Partial<GitExecutionError>);

    // Timeout remains retryable and distinctly coded
    await expect(
      readGitBlobsBatch({
        repoPath: dir,
        objectShas: [SHA_1],
        maxBlobBytes: 1024,
        maxTotalBytes: 2048,
        timeoutMs: 120,
        command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
      }),
    ).rejects.toMatchObject({
      code: 'GIT_BLOB_READ_TIMEOUT',
      retryable: true,
    } satisfies Partial<GitExecutionError>);

    // Pre-aborted signal fails immediately as non-retryable cancellation
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      readGitBlobsBatch({
        repoPath: dir,
        objectShas: [SHA_1],
        maxBlobBytes: 1024,
        maxTotalBytes: 2048,
        timeoutMs: 5000,
        signal: preAborted.signal,
        command: [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
      }),
    ).rejects.toMatchObject({
      code: 'GIT_BLOB_READ_ABORTED',
      retryable: false,
    } satisfies Partial<GitExecutionError>);

    // Mid-flight cancellation is non-retryable and terminates/reaps the child
    const pidFile = path.join(dir, 'child.pid');
    const script = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 10000);`;
    const controller = new AbortController();
    const promise = readGitBlobsBatch({
      repoPath: dir,
      objectShas: [SHA_1],
      maxBlobBytes: 1024,
      maxTotalBytes: 2048,
      timeoutMs: 5000,
      signal: controller.signal,
      command: [process.execPath, '-e', script],
    });

    // Wait briefly until the child writes its PID file
    const start = Date.now();
    while (!existsSync(pidFile) && Date.now() - start < 2000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    controller.abort();
    await expect(promise).rejects.toMatchObject({
      code: 'GIT_BLOB_READ_ABORTED',
      retryable: false,
    } satisfies Partial<GitExecutionError>);

    // Confirm the child process is no longer alive after rejection
    let alive = false;
    try {
      process.kill(childPid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
