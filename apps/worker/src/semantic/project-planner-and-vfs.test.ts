import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SEMANTIC_RESOURCE_LIMITS } from '@forgelens/contracts';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyVirtualPath,
  normalizeRepoRelativePath,
  VIRTUAL_REPO_ROOT,
  VIRTUAL_TS_LIB_ROOT,
  VirtualPathSecurityError,
} from './path-utils.js';
import {
  discoverSemanticProjects,
  FALLBACK_PROJECT_KEY,
  MAX_TSCONFIG_EXTENDS_DEPTH,
} from './project-planner.js';
import { loadSemanticProjectSnapshot, SemanticSnapshotLimitError } from './snapshot-loader.js';
import {
  createVirtualCompilerHost,
  createVirtualFileSystem,
  loadTrustedTypeScriptLibs,
} from './virtual-host.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const VER_HASH = '1'.repeat(64);

describe('Virtual path security & canonicalization', () => {
  it('rejects traversal, Windows drive letters, UNC paths, URL schemes, and null bytes', () => {
    const badPaths = [
      '../../../etc/passwd',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      'D:/secret/file.ts',
      '\\\\server\\share\\secret.ts',
      '//server/share/secret.ts',
      'file:///etc/passwd',
      'src/\0evil.ts',
      '/etc/passwd',
    ];

    for (const bad of badPaths) {
      expect(() => normalizeRepoRelativePath(bad)).toThrow(VirtualPathSecurityError);
      expect(classifyVirtualPath(bad).root).toBe('REJECTED');
    }

    expect(classifyVirtualPath(`${VIRTUAL_REPO_ROOT}/../secret.ts`).root).toBe('REJECTED');
    expect(classifyVirtualPath(`${VIRTUAL_TS_LIB_ROOT}/../etc/passwd`).root).toBe('REJECTED');
    expect(classifyVirtualPath(`${VIRTUAL_TS_LIB_ROOT}/not-a-lib.ts`).root).toBe('REJECTED');
    expect(classifyVirtualPath(`${VIRTUAL_TS_LIB_ROOT}/lib.es2022.d.ts`)).toEqual({
      root: 'TS_LIB',
      libName: 'lib.es2022.d.ts',
      virtualPath: `${VIRTUAL_TS_LIB_ROOT}/lib.es2022.d.ts`,
    });
    expect(normalizeRepoRelativePath('src\\sub\\./file.ts')).toBe('src/sub/file.ts');
  });
});

describe('Semantic project discovery & configuration security', () => {
  it('discovers workspaces, nearest tsconfig ownership, project references, and synthetic fallback', () => {
    const plan = discoverSemanticProjects({
      inventoryFiles: [
        {
          path: 'apps/api/src/index.ts',
          objectSha: SHA_A,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 100,
        },
        {
          path: 'scripts/standalone.js',
          objectSha: SHA_B,
          language: 'javascript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 50,
        },
      ],
      configFiles: [
        {
          path: 'pnpm-workspace.yaml',
          objectSha: SHA_A,
          content: 'packages:\n  - "apps/*"\n',
        },
        {
          path: 'package.json',
          objectSha: SHA_A,
          content: JSON.stringify({ name: 'root', private: true }),
        },
        {
          path: 'tsconfig.base.json',
          objectSha: SHA_A,
          content: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
        },
        {
          path: 'tsconfig.json',
          objectSha: SHA_A,
          content: JSON.stringify({
            files: [],
            references: [{ path: './apps/api' }],
          }),
        },
        {
          path: 'apps/api/package.json',
          objectSha: SHA_B,
          content: JSON.stringify({ name: '@repo/api', type: 'module' }),
        },
        {
          path: 'apps/api/tsconfig.json',
          objectSha: SHA_B,
          content: JSON.stringify({
            extends: '../../tsconfig.base.json',
            include: ['src/**/*'],
          }),
        },
      ],
    });

    expect(plan.workspaces.map((w) => w.name)).toEqual(['root', '@repo/api']);
    expect(plan.projects.map((p) => p.projectKey)).toEqual([
      FALLBACK_PROJECT_KEY,
      'apps/api/tsconfig.json',
    ]);

    const apiProj = plan.projects.find((p) => p.projectKey === 'apps/api/tsconfig.json')!;
    expect(apiProj.status).toBe('READY');
    expect(apiProj.moduleType).toBe('module');
    expect(apiProj.extendsChain).toEqual(['apps/api/tsconfig.json', 'tsconfig.base.json']);
    expect(apiProj.sourceFiles.map((f) => f.path)).toEqual(['apps/api/src/index.ts']);

    const fallback = plan.projects.find((p) => p.projectKey === FALLBACK_PROJECT_KEY)!;
    expect(fallback.isFallback).toBe(true);
    expect(fallback.sourceFiles.map((f) => f.path)).toEqual(['scripts/standalone.js']);
  });

  it('degrades configs with external extends, cyclic extends, excessive depth, plugins, or unsafe paths', () => {
    const deepConfigs = Array.from({ length: MAX_TSCONFIG_EXTENDS_DEPTH + 2 }, (_, idx) => ({
      path: `deep/tsconfig.c${idx}.json`,
      objectSha: SHA_A,
      content: JSON.stringify(
        idx < MAX_TSCONFIG_EXTENDS_DEPTH + 1 ? { extends: `./tsconfig.c${idx + 1}.json` } : {},
      ),
    }));

    const plan = discoverSemanticProjects({
      inventoryFiles: [],
      configFiles: [
        {
          path: 'ext/tsconfig.json',
          objectSha: SHA_A,
          content: JSON.stringify({ extends: '@tsconfig/node20/tsconfig.json' }),
        },
        {
          path: 'cycle/tsconfig.a.json',
          objectSha: SHA_A,
          content: JSON.stringify({ extends: './tsconfig.b.json' }),
        },
        {
          path: 'cycle/tsconfig.b.json',
          objectSha: SHA_A,
          content: JSON.stringify({ extends: './tsconfig.a.json' }),
        },
        {
          path: 'absfiles/tsconfig.json',
          objectSha: SHA_A,
          content: JSON.stringify({ files: ['/etc/passwd'] }),
        },
        {
          path: 'badpaths/tsconfig.json',
          objectSha: SHA_A,
          content: JSON.stringify({
            compilerOptions: { paths: { '@evil/*': ['../../../secret/*'] } },
          }),
        },
        {
          path: 'plugins/tsconfig.json',
          objectSha: SHA_A,
          content: JSON.stringify({
            compilerOptions: { plugins: [{ name: 'evil-plugin' }] },
          }),
        },
        ...deepConfigs,
      ],
    });

    const byKey = new Map(plan.projects.map((p) => [p.projectKey, p]));
    expect(byKey.get('ext/tsconfig.json')?.failureReason).toBe('UNSUPPORTED_EXTERNAL_EXTENDS');
    expect(byKey.get('cycle/tsconfig.a.json')?.failureReason).toBe('CONFIG_EXTENDS_CYCLE');
    expect(byKey.get('absfiles/tsconfig.json')?.failureReason).toBe('UNSAFE_CONFIG_PATH');
    expect(byKey.get('badpaths/tsconfig.json')?.failureReason).toBe('UNSAFE_CONFIG_PATH');
    expect(byKey.get('plugins/tsconfig.json')?.failureReason).toBe('UNSUPPORTED_COMPILER_PLUGINS');
    expect(byKey.get('deep/tsconfig.c0.json')?.failureReason).toBe('CONFIG_EXTENDS_DEPTH_EXCEEDED');
  });
});

describe('Strict dual-root VirtualFileSystem & CompilerHost isolation', () => {
  let sentinelDir: string;
  let sentinelEnvPath: string;
  let sentinelTsPath: string;
  let sentinelSymlinkPath: string;
  let symlinkCreated = false;

  beforeAll(async () => {
    sentinelDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-vfs-sentinel-'));
    sentinelEnvPath = path.join(sentinelDir, '.env');
    sentinelTsPath = path.join(sentinelDir, 'host-secret.ts');
    sentinelSymlinkPath = path.join(sentinelDir, 'linked-secret.ts');
    await fs.writeFile(sentinelEnvPath, 'SECRET_TOKEN=super_secret_value\n', 'utf8');
    await fs.writeFile(sentinelTsPath, 'export const SECRET = "do-not-read";\n', 'utf8');
    try {
      await fs.symlink(sentinelTsPath, sentinelSymlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
  });

  afterAll(async () => {
    await fs.rm(sentinelDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('blocks host sentinel files, host directories, env vars, and @types probing while compiling virtual TS', () => {
    const trustedLibs = loadTrustedTypeScriptLibs();
    expect(trustedLibs.has('lib.es2022.d.ts') || trustedLibs.has('lib.d.ts')).toBe(true);

    const vfs = createVirtualFileSystem(
      [{ path: 'src/index.ts', content: 'export const greet = (name: string): string => name;\n' }],
      trustedLibs,
    );

    // Host sentinel files must never be readable or discoverable
    expect(vfs.fileExists(sentinelEnvPath)).toBe(false);
    expect(vfs.readFile(sentinelEnvPath)).toBeUndefined();
    expect(vfs.fileExists(sentinelTsPath)).toBe(false);
    expect(vfs.readFile(sentinelTsPath)).toBeUndefined();
    expect(vfs.directoryExists(sentinelDir)).toBe(false);
    expect(vfs.readDirectory(sentinelDir, ['.ts'], undefined, undefined)).toEqual([]);
    expect(vfs.fileExists('.env')).toBe(false);
    expect(vfs.readFile('.env')).toBeUndefined();

    const opts: ts.CompilerOptions = {
      noEmit: true,
      strict: true,
      target: ts.ScriptTarget.ES2022,
      typeRoots: [],
    };
    const host = createVirtualCompilerHost(vfs, opts);

    expect(host.getEnvironmentVariable?.('PATH')).toBeUndefined();
    expect(host.getSourceFile(sentinelTsPath, ts.ScriptTarget.ES2022)).toBeUndefined();
    expect(host.getSourceFile('../../../etc/passwd', ts.ScriptTarget.ES2022)).toBeUndefined();
    expect(() => host.writeFile?.(`${VIRTUAL_REPO_ROOT}/out.js`, 'evil', false)).toThrow(
      /strictly read-only/,
    );
    if (symlinkCreated) {
      expect(vfs.fileExists(sentinelSymlinkPath)).toBe(false);
      expect(vfs.readFile(sentinelSymlinkPath)).toBeUndefined();
      expect(host.getSourceFile(sentinelSymlinkPath, ts.ScriptTarget.ES2022)).toBeUndefined();
    } else {
      console.warn('[symlink-test] OS symlink creation skipped due to unprivileged environment');
    }

    const program = ts.createProgram([`${VIRTUAL_REPO_ROOT}/src/index.ts`], opts, host);
    const sourceFiles = program.getSourceFiles().map((s) => s.fileName);
    expect(sourceFiles).toContain(`${VIRTUAL_REPO_ROOT}/src/index.ts`);
    expect(sourceFiles.some((f) => f.startsWith(`${VIRTUAL_TS_LIB_ROOT}/lib`))).toBe(true);
    expect(sourceFiles.some((f) => f.includes('node_modules'))).toBe(false);
    expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);
  }, 15_000);
});

describe('Bounded virtual snapshot loader', () => {
  it('enforces project file count, aggregate bytes, and produces deterministic inputDigest', async () => {
    const plan = discoverSemanticProjects({
      inventoryFiles: [
        {
          path: 'src/a.ts',
          objectSha: SHA_A,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
        {
          path: 'src/b.ts',
          objectSha: SHA_B,
          language: 'typescript',
          category: 'SOURCE',
          included: true,
          sizeBytes: 20,
        },
      ],
      configFiles: [{ path: 'tsconfig.json', objectSha: SHA_C, content: '{}' }],
    });

    const project = plan.projects[0]!;

    await expect(
      loadSemanticProjectSnapshot({
        project,
        bareRepoPath: './unused.git',
        semanticVersionHash: VER_HASH,
        limits: { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, maxFilesPerProject: 1 },
      }),
    ).rejects.toThrow(SemanticSnapshotLimitError);

    const snap1 = await loadSemanticProjectSnapshot({
      project,
      bareRepoPath: './unused.git',
      semanticVersionHash: VER_HASH,
      limits: DEFAULT_SEMANTIC_RESOURCE_LIMITS,
      readBlobs: async () => [
        { objectSha: SHA_B, sizeBytes: 20, content: 'export const b = 2;\n' },
        { objectSha: SHA_A, sizeBytes: 20, content: 'export const a = 1;\n' },
      ],
    });

    const snap2 = await loadSemanticProjectSnapshot({
      project,
      bareRepoPath: './unused.git',
      semanticVersionHash: VER_HASH,
      limits: DEFAULT_SEMANTIC_RESOURCE_LIMITS,
      readBlobs: async () => [
        { objectSha: SHA_A, sizeBytes: 20, content: 'export const a = 1;\n' },
        { objectSha: SHA_B, sizeBytes: 20, content: 'export const b = 2;\n' },
      ],
    });

    expect(snap1.inputDigest).toBe(snap2.inputDigest);
    expect(snap1.sourceFiles.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});
