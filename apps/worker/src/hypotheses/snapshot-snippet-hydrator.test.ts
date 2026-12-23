import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonicalJsonStringify } from '@forgelens/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execGit, GitExecutionError } from '../git/git-exec.js';
import { buildSnapshotStorageKey, resolveSnapshotPath } from '../git/snapshot-store.js';
import {
  type SelectableEvidenceItem,
  selectHypothesisEvidenceContext,
} from './evidence-selector.js';
import {
  HypothesisContextCancelledError,
  type HypothesisContextScope,
  type HypothesisInventoryFileRecord,
} from './prisma-hypothesis-lookup.js';
import {
  DEFAULT_SNIPPET_HYDRATION_BUDGETS,
  hydrateSnapshotSnippets,
} from './snapshot-snippet-hydrator.js';

function sha64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

async function gitWriteBlob(bareRepoPath: string, content: Buffer | string): Promise<string> {
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const tmpFile = path.join(bareRepoPath, `tmp-blob-${randomUUID()}`);
  await fs.writeFile(tmpFile, buf);
  try {
    const res = await execGit(['-C', bareRepoPath, 'hash-object', '-w', tmpFile], {
      timeoutMs: 5_000,
      maxOutputBytes: 4_096,
    });
    return res.stdout.trim().toLowerCase();
  } finally {
    await fs.rm(tmpFile, { force: true });
  }
}

describe('hydrateSnapshotSnippets', () => {
  let tmpRoot: string;
  const repoId = '11111111-1111-4111-8111-111111111111';
  let commitSha: string;
  let storageKey: string;
  let bareRepoPath: string;
  let validASha: string;
  let validBSha: string;
  let invalidUtf8Sha: string;
  let binaryNulSha: string;
  let multibyteSha: string;
  let longFileSha: string;
  let treeSha: string;

  beforeAll(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-hydrator-test-'));
    // Create a temporary bare repo to commit objects, then move/rename it to the canonical storageKey
    const stagingBare = path.join(tmpRoot, 'staging.git');
    await fs.mkdir(stagingBare, { recursive: true });
    await execGit(['init', '--bare', stagingBare], { timeoutMs: 5_000, maxOutputBytes: 65_536 });

    const fileAContent =
      Array.from({ length: 50 }, (_, i) => `const lineA${i + 1} = ${i + 1};`).join('\n') + '\n';
    const fileBContent =
      Array.from(
        { length: 40 },
        (_, i) => `export function fnB${i + 1}() { return ${i + 1}; }`,
      ).join('\n') + '\n';
    const multibyteContent = `${'🚀'.repeat(1200)}\nsecond line\n`; // 4800 bytes on line 1
    const longFileContent =
      Array.from({ length: 120 }, (_, i) => `// line ${i + 1} ${'x'.repeat(80)}`).join('\n') + '\n';

    validASha = await gitWriteBlob(stagingBare, fileAContent);
    validBSha = await gitWriteBlob(stagingBare, fileBContent);
    invalidUtf8Sha = await gitWriteBlob(stagingBare, Buffer.from([0xff, 0xfe, 0x80, 0x0a]));
    binaryNulSha = await gitWriteBlob(stagingBare, Buffer.from('abc\0def\n', 'utf8'));
    multibyteSha = await gitWriteBlob(stagingBare, multibyteContent);
    longFileSha = await gitWriteBlob(stagingBare, longFileContent);

    // Create a nested src/ tree and commit in stagingBare
    const { spawnSync } = await import('node:child_process');
    const srcTreeInput =
      [`100644 blob ${validASha}\ta.ts`, `100644 blob ${validBSha}\tb.ts`].join('\n') + '\n';
    const mkSrcTreeRes = spawnSync('git', ['-C', stagingBare, 'mktree'], {
      input: srcTreeInput,
      encoding: 'utf8',
    });
    if (mkSrcTreeRes.status !== 0) {
      throw new Error(`git mktree (src) failed: ${mkSrcTreeRes.stderr}`);
    }
    const srcTreeSha = mkSrcTreeRes.stdout.trim().toLowerCase();

    const rootTreeRes = spawnSync('git', ['-C', stagingBare, 'mktree'], {
      input: `040000 tree ${srcTreeSha}\tsrc\n`,
      encoding: 'utf8',
    });
    if (rootTreeRes.status !== 0) {
      throw new Error(`git mktree (root) failed: ${rootTreeRes.stderr}`);
    }
    treeSha = rootTreeRes.stdout.trim().toLowerCase();

    const commitRes = await execGit(
      [
        '-C',
        stagingBare,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit-tree',
        treeSha,
        '-m',
        'test snapshot',
      ],
      { timeoutMs: 5_000, maxOutputBytes: 4_096 },
    );
    commitSha = commitRes.stdout.trim().toLowerCase();
    storageKey = buildSnapshotStorageKey(repoId, commitSha);
    bareRepoPath = resolveSnapshotPath(tmpRoot, storageKey);
    await fs.mkdir(path.dirname(bareRepoPath), { recursive: true });
    await fs.rename(stagingBare, bareRepoPath);
  });

  afterAll(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  function makeScopeAndSelection(
    items: SelectableEvidenceItem[],
    eligibleFiles: HypothesisInventoryFileRecord[],
    overrides: Partial<HypothesisContextScope> = {},
  ): {
    scope: HypothesisContextScope;
    selection: ReturnType<typeof selectHypothesisEvidenceContext>;
  } {
    const selection = selectHypothesisEvidenceContext({
      items,
      edges: [],
      provenance: [],
    });

    const scope: HypothesisContextScope = {
      investigationId: '22222222-2222-4222-8222-222222222222',
      repositoryId: repoId,
      revisionId: '33333333-3333-4333-8333-333333333333',
      commitSha,
      snapshotId: '44444444-4444-4444-8444-444444444444',
      snapshotStorageKey: storageKey,
      snapshotObjectFormat: 'sha1',
      indexId: '55555555-5555-4555-8555-555555555555',
      generationId: '66666666-6666-4666-8666-666666666666',
      generation: 1,
      analyzerVersion: '1.0.0',
      effectiveVersionHash: sha64('evh'),
      inventoryId: '77777777-7777-4777-8777-777777777777',
      inventoryGeneration: 1,
      evidenceStatus: 'COMPLETE',
      evidenceTruncated: false,
      evidenceBuildDigest: sha64('build-digest'),
      bugReport: 'Bug report',
      symptoms: [{ id: '88888888-8888-4888-8888-888888888888', ordinal: 0, description: 'Sym' }],
      eligibleFiles,
      evidenceInput: { items, edges: [], provenance: [] },
      symbolsById: {},
      diagnosticsById: {},
      fileOutcomesById: {},
      ...overrides,
    };

    return { scope, selection };
  }

  function makeInvFile(
    filePath: string,
    objectSha: string,
    overrides: Partial<HypothesisInventoryFileRecord> = {},
  ): HypothesisInventoryFileRecord {
    return {
      id: randomUUID(),
      path: filePath,
      objectSha,
      objectType: 'BLOB',
      fileMode: '100644',
      sizeBytes: null,
      isExecutable: false,
      language: 'typescript',
      category: 'SOURCE',
      included: true,
      ...overrides,
    };
  }

  function makeFileItem(
    idx: number,
    filePath: string,
    relevanceScore = 500,
  ): SelectableEvidenceItem {
    return {
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      evidenceKey: sha64(`item-${idx}-${filePath}`),
      itemKind: 'FILE',
      factStatus: 'VERIFIED_PRESENT',
      attributionSummary: 'CONTEXT_ONLY',
      hopDistance: 1,
      relevanceScore,
      label: filePath,
      filePath,
      externalPackage: null,
      symbolId: null,
      diagnosticId: null,
      fileOutcomeId: null,
    };
  }

  it('hydrates snippets from real bare Git snapshot, verifies pinned identity, computes stable keys/SHA256, and does not mutate inputs', async () => {
    const symId = sha64('sym-a');
    const diagId = randomUUID();
    const items: SelectableEvidenceItem[] = [
      {
        ...makeFileItem(1, 'src/a.ts', 1000),
        itemKind: 'SYMBOL',
        attributionSummary: 'EXACT_SEED',
        hopDistance: 0,
        symbolId: symId,
      },
      {
        ...makeFileItem(2, 'src/b.ts', 800),
        itemKind: 'DIAGNOSTIC',
        diagnosticId: diagId,
      },
    ];
    const eligibleFiles = [makeInvFile('src/a.ts', validASha), makeInvFile('src/b.ts', validBSha)];

    const { scope, selection } = makeScopeAndSelection(items, eligibleFiles, {
      symbolsById: {
        [symId]: {
          symbolId: symId,
          filePath: 'src/a.ts',
          name: 'lineA20',
          fullyQualifiedName: 'src/a.ts#lineA20',
          kind: 'VARIABLE',
          startLine: 20,
          startColumn: 0,
          endLine: 22,
          endColumn: 10,
        },
      },
      diagnosticsById: {
        [diagId]: {
          id: diagId,
          filePath: 'src/b.ts',
          severity: 'ERROR',
          code: 'ERR',
          message: 'Bad',
          startLine: 20,
          startColumn: 2,
          source: 'TS_COMPILER_API',
        },
      },
    });

    const frozenScope = Object.freeze({
      ...scope,
      eligibleFiles: Object.freeze(scope.eligibleFiles.map((f) => Object.freeze({ ...f }))),
    }) as unknown as HypothesisContextScope;
    const frozenSelection = Object.freeze({
      ...selection,
      items: Object.freeze(selection.items.map((i) => Object.freeze({ ...i }))),
    }) as unknown as ReturnType<typeof selectHypothesisEvidenceContext>;

    const res = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope: frozenScope,
      selection: frozenSelection,
    });

    expect(res.snippetTruncated).toBe(false);
    expect(res.admittedFileCount).toBe(2);
    expect(res.snippets).toHaveLength(2);

    // Symbol window: 20-10=10 .. 22+10=32
    expect(res.snippets[0]!.alias).toBe('S1');
    expect(res.snippets[0]!.filePath).toBe('src/a.ts');
    expect(res.snippets[0]!.startLine).toBe(10);
    expect(res.snippets[0]!.endLine).toBe(32);
    expect(res.snippets[0]!.requestingAliases).toEqual(['E1']);
    expect(res.snippets[0]!.snippetKey).toBe(
      sha64(canonicalJsonStringify(['run-1', 'src/a.ts', validASha, 10, 32])),
    );
    expect(res.snippets[0]!.snippetSha256).toBe(
      sha64(Buffer.from(res.snippets[0]!.content, 'utf8').toString('utf8')),
    );

    // Diagnostic window: 20-15=5 .. 20+15=35
    expect(res.snippets[1]!.alias).toBe('S2');
    expect(res.snippets[1]!.filePath).toBe('src/b.ts');
    expect(res.snippets[1]!.startLine).toBe(5);
    expect(res.snippets[1]!.endLine).toBe(35);
    expect(res.snippets[1]!.requestingAliases).toEqual(['E2']);
  });

  it('rejects wrong commitSha, invalid storageKey, missing snapshot, and object SHA / size mismatches', async () => {
    const { scope, selection } = makeScopeAndSelection(
      [makeFileItem(1, 'src/a.ts')],
      [makeInvFile('src/a.ts', validASha)],
    );

    // Wrong commitSha (not in snapshot)
    const wrongCommit = sha40('missing-commit');
    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: {
          ...scope,
          commitSha: wrongCommit,
          snapshotStorageKey: buildSnapshotStorageKey(repoId, wrongCommit),
        },
        selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'SNAPSHOT_MISSING_OR_CORRUPT',
      retryable: false,
    });

    // Storage key mismatch
    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: { ...scope, snapshotStorageKey: '../escape.git' },
        selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'INVALID_STORAGE_KEY',
      retryable: false,
    });

    // Read-time blob size mismatch vs inventory sizeBytes (actual > inventory and actual < inventory)
    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: {
          ...scope,
          eligibleFiles: [makeInvFile('src/a.ts', validASha, { sizeBytes: 1 })],
        },
        selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'BLOB_SIZE_MISMATCH',
      retryable: false,
    });

    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: {
          ...scope,
          eligibleFiles: [makeInvFile('src/a.ts', validASha, { sizeBytes: 200_000 })],
        },
        selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'BLOB_SIZE_MISMATCH',
      retryable: false,
    });

    // Object SHA mismatch returned by reader
    await expect(
      hydrateSnapshotSnippets(
        { runId: 'run-1', snapshotStorageDir: tmpRoot, scope, selection },
        {
          readBlobs: async () => [{ objectSha: sha40('wrong'), sizeBytes: 10, content: 'x' }],
        },
      ),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'OBJECT_SHA_MISMATCH',
      retryable: false,
    });
  });

  it('omits binary, excluded, non-BLOB, and oversized files with snippetTruncated=true', async () => {
    const items = [
      makeFileItem(1, 'src/excluded.ts', 900),
      makeFileItem(2, 'src/bin-cat.bin', 800),
      makeFileItem(3, 'src/bin-nul.dat', 700),
      makeFileItem(4, 'src/tree-entry', 600),
      makeFileItem(5, 'src/huge.ts', 500),
      makeFileItem(6, 'src/a.ts', 400),
    ];
    const eligibleFiles = [
      // src/excluded.ts omitted from eligibleFiles
      makeInvFile('src/bin-cat.bin', validBSha, { category: 'BINARY' }),
      makeInvFile('src/bin-nul.dat', binaryNulSha),
      makeInvFile('src/tree-entry', treeSha, { objectType: 'COMMIT' }),
      makeInvFile('src/huge.ts', validBSha, {
        sizeBytes: DEFAULT_SNIPPET_HYDRATION_BUDGETS.maxBlobBytes + 1,
      }),
      makeInvFile('src/a.ts', validASha),
    ];
    const { scope, selection } = makeScopeAndSelection(items, eligibleFiles);

    const res = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope,
      selection,
    });

    expect(res.snippetTruncated).toBe(true);
    expect(res.snippets.map((s) => s.filePath)).toEqual(['src/a.ts']);
    expect(res.omissionReasons).toEqual([
      'BINARY_CONTENT',
      'BINARY_FILE',
      'BLOB_TOO_LARGE_INVENTORY',
      'EXCLUDED_OR_NOT_IN_INVENTORY',
      'NON_BLOB_INVENTORY_ENTRY',
    ]);
  });

  it('isolates GIT_BLOB_INVALID_UTF8 without losing valid neighboring files in real Git repo', async () => {
    const items = [makeFileItem(1, 'src/bad.txt', 900), makeFileItem(2, 'src/a.ts', 800)];
    const eligibleFiles = [
      makeInvFile('src/bad.txt', invalidUtf8Sha),
      makeInvFile('src/a.ts', validASha),
    ];
    const { scope, selection } = makeScopeAndSelection(items, eligibleFiles);

    const res = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope,
      selection,
    });

    expect(res.snippetTruncated).toBe(true);
    expect(res.omissionReasons).toEqual(['INVALID_UTF8']);
    expect(res.snippets).toHaveLength(1);
    expect(res.snippets[0]!.filePath).toBe('src/a.ts');
  });

  it('classifies missing blob and non-blob as nonretryable, and timeout/spawn/batch-exit as retryable, and propagates AbortSignal', async () => {
    const { scope, selection } = makeScopeAndSelection(
      [makeFileItem(1, 'src/a.ts')],
      [makeInvFile('src/a.ts', sha40('nonexistent-blob'))],
    );

    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope,
        selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'GIT_BLOB_MISSING',
      retryable: false,
    });

    const treeScope = makeScopeAndSelection(
      [makeFileItem(1, 'src/a.ts')],
      [makeInvFile('src/a.ts', treeSha)],
    );
    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: treeScope.scope,
        selection: treeScope.selection,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'NOT_BLOB',
      retryable: false,
    });

    const retryCases: Array<[string, string]> = [
      ['GIT_BLOB_READ_TIMEOUT', 'GIT_BLOB_READ_TIMEOUT'],
      ['GIT_SPAWN_ERROR', 'SPAWN_ERROR'],
      ['GIT_BATCH_EXIT_ERROR', 'BATCH_EXIT_ERROR'],
    ];
    for (const [gitCode, expectedCode] of retryCases) {
      await expect(
        hydrateSnapshotSnippets(
          {
            runId: 'run-1',
            snapshotStorageDir: tmpRoot,
            scope: treeScope.scope,
            selection: treeScope.selection,
          },
          {
            verifySnapshot: async () => {},
            readBlobs: async () => {
              throw new GitExecutionError(gitCode, 'transient', true);
            },
          },
        ),
      ).rejects.toMatchObject({
        name: 'SnapshotSnippetHydrationError',
        code: expectedCode,
        retryable: true,
      });
    }

    const ac = new AbortController();
    ac.abort();
    await expect(
      hydrateSnapshotSnippets({
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: treeScope.scope,
        selection: treeScope.selection,
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(HypothesisContextCancelledError);
  });

  it('produces identical S# aliases under reversed input order and enforces maxFiles=20 deterministically', async () => {
    const items = Array.from({ length: 22 }, (_, i) =>
      makeFileItem(i + 1, `src/f${String(i + 1).padStart(2, '0')}.ts`, 1000 - i),
    );
    const eligibleFiles = items.map((it) => makeInvFile(it.filePath!, validASha));

    const forward = makeScopeAndSelection(items, eligibleFiles);
    const reversed = makeScopeAndSelection([...items].reverse(), [...eligibleFiles].reverse());

    const r1 = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope: forward.scope,
      selection: forward.selection,
    });
    const r2 = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope: reversed.scope,
      selection: reversed.selection,
    });

    expect(r1.admittedFileCount).toBe(20);
    expect(r1.snippetTruncated).toBe(true);
    expect(r1.omissionReasons).toEqual(['MAX_FILES_EXCEEDED']);
    expect(r1.snippets.map((s) => [s.alias, s.filePath, s.snippetKey])).toEqual(
      r2.snippets.map((s) => [s.alias, s.filePath, s.snippetKey]),
    );
  });

  it('merges overlapping, adjacent, and identical windows, preserves E# aliases, and splits when limits would be exceeded', async () => {
    const s1 = sha64('s1');
    const s2 = sha64('s2');
    const s3 = sha64('s3');
    const s4 = sha64('s4');
    const items: SelectableEvidenceItem[] = [
      { ...makeFileItem(1, 'src/long.ts', 1000), itemKind: 'SYMBOL', symbolId: s1 },
      { ...makeFileItem(2, 'src/long.ts', 950), itemKind: 'SYMBOL', symbolId: s2 },
      { ...makeFileItem(3, 'src/long.ts', 900), itemKind: 'SYMBOL', symbolId: s3 },
      { ...makeFileItem(4, 'src/long.ts', 850), itemKind: 'SYMBOL', symbolId: s4 },
    ];
    const { scope, selection } = makeScopeAndSelection(
      items,
      [makeInvFile('src/long.ts', longFileSha)],
      {
        symbolsById: {
          // s1: 11-10=1 .. 15+10=25
          [s1]: {
            symbolId: s1,
            filePath: 'src/long.ts',
            name: 's1',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 11,
            startColumn: 0,
            endLine: 15,
            endColumn: 1,
          },
          // s2: identical to s1 (1..25) -> collapses
          [s2]: {
            symbolId: s2,
            filePath: 'src/long.ts',
            name: 's2',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 11,
            startColumn: 0,
            endLine: 15,
            endColumn: 1,
          },
          // s3: 26-10=16 .. 27+10=37 -> overlaps 1..25 (37 lines, ~3400 bytes <= 4096) -> merges!
          [s3]: {
            symbolId: s3,
            filePath: 'src/long.ts',
            name: 's3',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 26,
            startColumn: 0,
            endLine: 27,
            endColumn: 1,
          },
          // s4: 58-10=48 .. 60+10=70 -> 1..70 exceeds 60 lines, must remain separate
          [s4]: {
            symbolId: s4,
            filePath: 'src/long.ts',
            name: 's4',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 58,
            startColumn: 0,
            endLine: 60,
            endColumn: 1,
          },
        },
      },
    );

    const res = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope,
      selection,
    });

    expect(res.snippets).toHaveLength(2);
    // S1 merged s1 + s2 + s3: lines 1..37
    expect(res.snippets[0]!.startLine).toBe(1);
    expect(res.snippets[0]!.endLine).toBe(37);
    expect(res.snippets[0]!.requestingAliases).toEqual(['E1', 'E2', 'E3']);
    // S2 kept separate because 1..70 > 60 lines
    expect(res.snippets[1]!.startLine).toBe(48);
    expect(res.snippets[1]!.endLine).toBe(70);
    expect(res.snippets[1]!.requestingAliases).toEqual(['E4']);
  });

  it('enforces multibyte UTF-8 per-snippet 4,096-byte limit and total 32,768-byte snippet budget', async () => {
    const multiScope = makeScopeAndSelection(
      [makeFileItem(1, 'src/multi.ts')],
      [makeInvFile('src/multi.ts', multibyteSha)],
    );
    const multiRes = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope: multiScope.scope,
      selection: multiScope.selection,
    });

    expect(multiRes.snippetTruncated).toBe(true);
    expect(multiRes.omissionReasons).toContain('SNIPPET_BYTE_LIMIT');
    expect(multiRes.snippets).toHaveLength(1);
    expect(multiRes.snippets[0]!.byteLength).toBeLessThanOrEqual(4_096);
    // Ensure valid UTF-8 (no replacement char U+FFFD from split surrogate/multibyte)
    expect(multiRes.snippets[0]!.content.includes('\uFFFD')).toBe(false);

    // Total snippet byte budget: 10 files * ~3,500 bytes > 32,768 bytes
    const items = Array.from({ length: 10 }, (_, i) =>
      makeFileItem(i + 1, `src/big${i + 1}.ts`, 1000 - i),
    );
    const eligibleFiles = items.map((it) => makeInvFile(it.filePath!, longFileSha));
    const totalScope = makeScopeAndSelection(items, eligibleFiles);

    const totalRes = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope: totalScope.scope,
      selection: totalScope.selection,
    });

    expect(totalRes.snippetTruncated).toBe(true);
    expect(totalRes.omissionReasons).toContain('MAX_TOTAL_SNIPPET_BYTES_EXCEEDED');
    expect(totalRes.totalSnippetBytes).toBeLessThanOrEqual(32_768);
    expect(totalRes.snippets.length).toBeLessThan(10);
    for (const snip of totalRes.snippets) {
      expect(snip.byteLength).toBe(Buffer.byteLength(snip.content, 'utf8'));
    }
  });

  it('prevents merging adjacent windows within 60 lines when combined bytes exceed 4,096 and accounts for newline bytes', async () => {
    const s1 = sha64('byte-s1');
    const s2 = sha64('byte-s2');
    const items: SelectableEvidenceItem[] = [
      { ...makeFileItem(1, 'src/long.ts', 1000), itemKind: 'SYMBOL', symbolId: s1 },
      { ...makeFileItem(2, 'src/long.ts', 900), itemKind: 'SYMBOL', symbolId: s2 },
    ];
    // s1: 11..15 -> 1..25 (25 lines, ~2300 bytes)
    // s2: 36..37 -> 26..47 (22 lines, ~2050 bytes) -> adjacent, 47 <= 60 lines, but ~4350 > 4096 bytes
    const { scope, selection } = makeScopeAndSelection(
      items,
      [makeInvFile('src/long.ts', longFileSha)],
      {
        symbolsById: {
          [s1]: {
            symbolId: s1,
            filePath: 'src/long.ts',
            name: 's1',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 11,
            startColumn: 0,
            endLine: 15,
            endColumn: 1,
          },
          [s2]: {
            symbolId: s2,
            filePath: 'src/long.ts',
            name: 's2',
            fullyQualifiedName: null,
            kind: 'FUNCTION',
            startLine: 36,
            startColumn: 0,
            endLine: 37,
            endColumn: 1,
          },
        },
      },
    );

    const res = await hydrateSnapshotSnippets({
      runId: 'run-1',
      snapshotStorageDir: tmpRoot,
      scope,
      selection,
    });

    expect(res.snippets).toHaveLength(2);
    expect(res.snippets[0]!.startLine).toBe(1);
    expect(res.snippets[0]!.endLine).toBe(25);
    expect(res.snippets[0]!.requestingAliases).toEqual(['E1']);
    expect(res.snippets[1]!.startLine).toBe(26);
    expect(res.snippets[1]!.endLine).toBe(47);
    expect(res.snippets[1]!.requestingAliases).toEqual(['E2']);
    for (const s of res.snippets) {
      expect(s.byteLength).toBe(Buffer.byteLength(s.content, 'utf8'));
    }

    // Newline byte pushes 2048 + 1 (\n) + 2048 = 4097 > 4096 -> trims line 2
    const nlScope = makeScopeAndSelection(
      [makeFileItem(1, 'src/nl.ts')],
      [makeInvFile('src/nl.ts', validASha)],
    );
    const twoLine4097 = `${'a'.repeat(2048)}\n${'b'.repeat(2048)}\n`;
    const nlRes = await hydrateSnapshotSnippets(
      {
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope: nlScope.scope,
        selection: nlScope.selection,
      },
      {
        verifySnapshot: async () => {},
        readBlobs: async () => [
          {
            objectSha: validASha,
            sizeBytes: Buffer.byteLength(twoLine4097, 'utf8'),
            content: twoLine4097,
          },
        ],
      },
    );
    expect(nlRes.snippetTruncated).toBe(true);
    expect(nlRes.omissionReasons).toContain('SNIPPET_BYTE_LIMIT');
    expect(nlRes.snippets[0]!.startLine).toBe(1);
    expect(nlRes.snippets[0]!.endLine).toBe(1);
    expect(nlRes.snippets[0]!.byteLength).toBe(2048);
    expect(nlRes.snippets[0]!.byteLength).toBe(
      Buffer.byteLength(nlRes.snippets[0]!.content, 'utf8'),
    );
  });

  it('detects SHA mismatch for an individual path in a multi-blob batch and aborts active reads', async () => {
    const items = [makeFileItem(1, 'src/a.ts', 900), makeFileItem(2, 'src/b.ts', 800)];
    const eligibleFiles = [makeInvFile('src/a.ts', validASha), makeInvFile('src/b.ts', validBSha)];
    const { scope, selection } = makeScopeAndSelection(items, eligibleFiles);

    await expect(
      hydrateSnapshotSnippets(
        { runId: 'run-1', snapshotStorageDir: tmpRoot, scope, selection },
        {
          verifySnapshot: async () => {},
          readBlobs: async () => [
            { objectSha: validASha, sizeBytes: 10, content: 'const a = 1;\n' },
            { objectSha: sha40('tampered-b'), sizeBytes: 10, content: 'const b = 2;\n' },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'OBJECT_SHA_MISMATCH',
      retryable: false,
    });

    // Active-read cancellation while readBlobs is in flight
    const ac = new AbortController();
    let markInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      markInFlight = resolve;
    });

    const hydrationPromise = hydrateSnapshotSnippets(
      { runId: 'run-1', snapshotStorageDir: tmpRoot, scope, selection, signal: ac.signal },
      {
        verifySnapshot: async () => {},
        readBlobs: (opts) =>
          new Promise((_resolve, reject) => {
            markInFlight();
            opts.signal?.addEventListener(
              'abort',
              () => reject(new GitExecutionError('GIT_BLOB_READ_ABORTED', 'aborted', false)),
              { once: true },
            );
          }),
      },
    );

    await inFlight;
    ac.abort();
    await expect(hydrationPromise).rejects.toBeInstanceOf(HypothesisContextCancelledError);
  });

  it('isolates unknown-size total blob budget overflow while failing closed on known-size contradiction', async () => {
    const items = [makeFileItem(1, 'src/a.ts', 900), makeFileItem(2, 'src/b.ts', 800)];
    const unknownSizeFiles = [
      makeInvFile('src/a.ts', validASha, { sizeBytes: null }),
      makeInvFile('src/b.ts', validBSha, { sizeBytes: null }),
    ];
    const { scope, selection } = makeScopeAndSelection(items, unknownSizeFiles);

    const contentA = 'const a = 1;\n';
    const contentB = 'const b = 2;\n'.repeat(20);
    const sizeA = Buffer.byteLength(contentA, 'utf8');
    const sizeB = Buffer.byteLength(contentB, 'utf8');

    const res = await hydrateSnapshotSnippets(
      {
        runId: 'run-1',
        snapshotStorageDir: tmpRoot,
        scope,
        selection,
        budgets: { maxTotalBlobBytes: sizeA + 10 },
      },
      {
        verifySnapshot: async () => {},
        readBlobs: async (opts) => {
          if (opts.objectShas.length === 2) {
            throw new GitExecutionError('GIT_BATCH_TOTAL_BYTES_EXCEEDED', 'batch exceeded', false);
          }
          if (opts.objectShas[0] === validASha) {
            return [{ objectSha: validASha, sizeBytes: sizeA, content: contentA }];
          }
          if (sizeB > opts.maxTotalBytes) {
            throw new GitExecutionError(
              'GIT_BATCH_TOTAL_BYTES_EXCEEDED',
              'exceeded remaining',
              false,
            );
          }
          return [{ objectSha: validBSha, sizeBytes: sizeB, content: contentB }];
        },
      },
    );

    expect(res.snippetTruncated).toBe(true);
    expect(res.omissionReasons).toEqual(['MAX_TOTAL_BLOB_BYTES_EXCEEDED']);
    expect(res.snippets.map((s) => s.filePath)).toEqual(['src/a.ts']);

    // When all sizes are known and Git still exceeds maxTotalBytes -> nonretryable BLOB_SIZE_MISMATCH
    const knownScope = makeScopeAndSelection(items, [
      makeInvFile('src/a.ts', validASha, { sizeBytes: sizeA }),
      makeInvFile('src/b.ts', validBSha, { sizeBytes: 5 }),
    ]);
    await expect(
      hydrateSnapshotSnippets(
        {
          runId: 'run-1',
          snapshotStorageDir: tmpRoot,
          scope: knownScope.scope,
          selection: knownScope.selection,
          budgets: { maxTotalBlobBytes: sizeA + 10 },
        },
        {
          verifySnapshot: async () => {},
          readBlobs: async () => {
            throw new GitExecutionError('GIT_BATCH_TOTAL_BYTES_EXCEEDED', 'actual larger', false);
          },
        },
      ),
    ).rejects.toMatchObject({
      name: 'SnapshotSnippetHydrationError',
      code: 'BLOB_SIZE_MISMATCH',
      retryable: false,
    });
  });
});
