import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitExecutionError } from '../git/git-exec.js';
import { classifyInventoryEntry } from './file-classifier.js';
import { enumerateGitTree, escapePathForLog, parseGitLsTreeBuffer } from './tree-enumerator.js';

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

describe('Git tree NUL-delimited parser & path validation', () => {
  const sha = 'a'.repeat(40);

  it('preserves valid UTF-8 filenames containing spaces, tabs, newlines, and backslashes', () => {
    const records = [
      Buffer.from(`100644 blob ${sha}      12\tsrc/dir with spaces/file\tname\nline.ts\0`, 'utf8'),
      Buffer.from(`100755 blob ${sha}     100\tscripts/run\\me.sh\0`, 'utf8'),
      Buffer.from(`160000 commit ${sha}       -\tvendor/submod\0`, 'utf8'),
    ];
    const buf = Buffer.concat(records);
    const parsed = parseGitLsTreeBuffer(buf, { maxFiles: 100 });

    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({
      path: 'src/dir with spaces/file\tname\nline.ts',
      objectSha: sha,
      objectType: 'BLOB',
      fileMode: '100644',
      sizeBytes: 12,
      isExecutable: false,
    });
    expect(parsed[1]).toMatchObject({
      path: 'scripts/run\\me.sh',
      isExecutable: true,
      fileMode: '100755',
    });
    expect(parsed[2]).toEqual({
      path: 'vendor/submod',
      objectSha: sha,
      objectType: 'COMMIT',
      fileMode: '160000',
      sizeBytes: null,
      isExecutable: false,
    });
    expect(escapePathForLog(parsed[0]!.path)).toContain('\\n');
  });

  it('rejects invalid UTF-8 bytes, absolute paths, and traversal segments', () => {
    const invalidUtf8 = Buffer.concat([
      Buffer.from(`100644 blob ${sha}      10\t`, 'ascii'),
      Buffer.from([0xff, 0xfe, 0x00]),
    ]);
    expect(() => parseGitLsTreeBuffer(invalidUtf8, { maxFiles: 10 })).toThrow('invalid UTF-8');

    for (const badPath of ['/etc/passwd', 'src/../secret.ts', 'src/./index.ts', 'a//b.ts']) {
      const buf = Buffer.from(`100644 blob ${sha}      10\t${badPath}\0`, 'utf8');
      expect(() => parseGitLsTreeBuffer(buf, { maxFiles: 10 })).toThrow(GitExecutionError);
    }
  });

  it('rejects malformed or unterminated ls-tree output and enforces maxFiles', () => {
    const unterminated = Buffer.from(`100644 blob ${sha}      10\tsrc/a.ts`, 'utf8');
    expect(() => parseGitLsTreeBuffer(unterminated, { maxFiles: 10 })).toThrow('Unterminated');

    const malformed = Buffer.from(`not-a-valid-meta\tsrc/a.ts\0`, 'utf8');
    expect(() => parseGitLsTreeBuffer(malformed, { maxFiles: 10 })).toThrow('Malformed');

    const twoEntries = Buffer.concat([
      Buffer.from(`100644 blob ${sha}      10\tsrc/a.ts\0`, 'utf8'),
      Buffer.from(`100644 blob ${sha}      10\tsrc/b.ts\0`, 'utf8'),
    ]);
    expect(() => parseGitLsTreeBuffer(twoEntries, { maxFiles: 1 })).toThrow(
      'exceeded maximum limit of 1',
    );
  });
});

describe('Deterministic local bare Git repository enumeration & output limits', () => {
  let tmpRoot: string;
  let bareDir: string;
  let commitSha: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-inv-enum-'));
    const workDir = path.join(tmpRoot, 'work');
    bareDir = path.join(tmpRoot, 'bare.git');
    await fs.mkdir(workDir);

    await runRawGit(['init', '-b', 'main'], workDir);
    await fs.mkdir(path.join(workDir, 'src', 'with space'), { recursive: true });
    await fs.writeFile(
      path.join(workDir, 'src', 'with space', 'app.ts'),
      'export const x = 1;\n',
      'utf8',
    );
    await fs.writeFile(path.join(workDir, 'README.md'), '# Repo\n', 'utf8');

    // Add symlink entry directly via git update-index (works deterministically on Windows too)
    const linkTargetBlob = await runRawGit(['hash-object', '-w', 'README.md'], workDir);
    await execFileAsync(
      'git',
      ['update-index', '--add', '--cacheinfo', `120000,${linkTargetBlob},evil-link`],
      { cwd: workDir },
    );

    // Add submodule gitlink entry (160000) directly in index without fetching any submodule
    await execFileAsync(
      'git',
      ['update-index', '--add', '--cacheinfo', `160000,${'b'.repeat(40)},deps/submod`],
      { cwd: workDir },
    );

    await runRawGit(['add', 'src', 'README.md'], workDir);
    await runRawGit(['commit', '-m', 'Inventory test commit'], workDir);
    commitSha = await runRawGit(['rev-parse', 'HEAD'], workDir);
    await runRawGit(['clone', '--bare', workDir, bareDir]);
  }, 30_000);

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('enumerates files, symlinks, and submodules from bare repo without checkout', async () => {
    const entries = await enumerateGitTree(bareDir, commitSha, {
      maxFiles: 100,
      maxTreeOutputBytes: 1024 * 1024,
      timeoutMs: 10_000,
    });

    const byPath = new Map(entries.map((e) => [e.path, e]));
    expect(byPath.get('src/with space/app.ts')?.objectType).toBe('BLOB');
    expect(byPath.get('evil-link')?.fileMode).toBe('120000');
    expect(byPath.get('deps/submod')?.fileMode).toBe('160000');
    expect(byPath.get('deps/submod')?.objectType).toBe('COMMIT');
    expect(byPath.get('deps/submod')?.sizeBytes).toBeNull();
  });

  it('fails explicitly when tree output exceeds maxTreeOutputBytes independently of maxFiles', async () => {
    await expect(
      enumerateGitTree(bareDir, commitSha, {
        maxFiles: 1000,
        maxTreeOutputBytes: 50,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow('exceeded limit of 50 bytes');
  });
});

describe('File classification & exclusion rules', () => {
  const sha = 'c'.repeat(40);
  const makeEntry = (
    filePath: string,
    overrides?: Partial<{
      fileMode: string;
      objectType: 'BLOB' | 'COMMIT';
      sizeBytes: number | null;
    }>,
  ) => ({
    path: filePath,
    objectSha: sha,
    objectType: overrides?.objectType ?? ('BLOB' as const),
    fileMode: overrides?.fileMode ?? '100644',
    sizeBytes: overrides?.sizeBytes !== undefined ? overrides.sizeBytes : 100,
    isExecutable: overrides?.fileMode === '100755',
  });

  it('classifies TypeScript, JavaScript, tests, config, docs, build tooling, and preserves src/build', () => {
    expect(classifyInventoryEntry(makeEntry('src/index.ts'), { maxFileBytes: 1000 })).toMatchObject(
      {
        language: 'typescript',
        category: 'SOURCE',
        included: true,
        exclusionReason: null,
      },
    );
    expect(
      classifyInventoryEntry(makeEntry('src/legacy.js'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'javascript',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/component.tsx'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'tsx',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/component.jsx'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'jsx',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/Component.TSX'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'tsx',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/Widget.JSX'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'jsx',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/module.mts'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'typescript',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/module.cjs'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'javascript',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/worker.py'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'python',
      category: 'SOURCE',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/notes.unknownext'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: null,
      category: 'UNKNOWN',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/app.test.ts'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'typescript',
      category: 'TEST',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('tsconfig.json'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      language: 'json',
      category: 'CONFIG',
      included: true,
    });
    expect(classifyInventoryEntry(makeEntry('README.md'), { maxFileBytes: 1000 })).toMatchObject({
      language: 'markdown',
      category: 'DOCUMENTATION',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('.github/workflows/ci.yml'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      category: 'BUILD_TOOLING',
      included: true,
    });
    expect(
      classifyInventoryEntry(makeEntry('src/build/helper.ts'), { maxFileBytes: 1000 }),
    ).toMatchObject({
      category: 'SOURCE',
      included: true,
    });
  });

  it('applies explicit exclusions for symlinks, submodules, vendored, generated, ignored, binary, and oversized files', () => {
    expect(
      classifyInventoryEntry(makeEntry('link', { fileMode: '120000', sizeBytes: 12 }), {
        maxFileBytes: 1000,
      }),
    ).toMatchObject({ included: false, exclusionReason: 'SYMLINK' });

    expect(
      classifyInventoryEntry(
        makeEntry('submod', { fileMode: '160000', objectType: 'COMMIT', sizeBytes: null }),
        { maxFileBytes: 1000 },
      ),
    ).toMatchObject({ included: false, exclusionReason: 'SUBMODULE' });

    expect(
      classifyInventoryEntry(makeEntry('node_modules/pkg/index.js'), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, category: 'VENDORED', exclusionReason: 'VENDORED_FILE' });

    expect(
      classifyInventoryEntry(makeEntry('dist/index.js'), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, exclusionReason: 'IGNORED_DIRECTORY' });

    expect(
      classifyInventoryEntry(makeEntry('build/output.js'), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, exclusionReason: 'IGNORED_DIRECTORY' });

    expect(
      classifyInventoryEntry(makeEntry('pnpm-lock.yaml'), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, category: 'GENERATED', exclusionReason: 'GENERATED_FILE' });

    expect(
      classifyInventoryEntry(makeEntry('assets/logo.png'), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, category: 'BINARY', exclusionReason: 'BINARY_FILE' });

    expect(
      classifyInventoryEntry(makeEntry('src/huge.ts', { sizeBytes: 5000 }), { maxFileBytes: 1000 }),
    ).toMatchObject({ included: false, category: 'SOURCE', exclusionReason: 'OVERSIZED_FILE' });

    expect(classifyInventoryEntry(makeEntry('notes.custom'), { maxFileBytes: 1000 })).toMatchObject(
      { included: true, category: 'UNKNOWN', exclusionReason: null },
    );
  });
});
