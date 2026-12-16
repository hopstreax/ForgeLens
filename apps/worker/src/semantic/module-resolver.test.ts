import {
  computeCanonicalSymbolId,
  DEFAULT_SEMANTIC_RESOURCE_LIMITS,
  type SemanticStructuralSymbolRef,
} from '@forgelens/contracts';
import { describe, expect, it } from 'vitest';
import {
  getSemanticAdapterVersionInfo,
  type SemanticSubprocessRequest,
} from './subprocess-contracts.js';
import { runSemanticSubprocess } from './subprocess-runner.js';
import { executeSemanticSubprocessRequest } from './subprocess-worker.js';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);

function makeSym(
  filePath: string,
  kind: SemanticStructuralSymbolRef['kind'],
  name: string,
  startLine: number,
  startColumn: number,
  endLine: number,
  endColumn: number,
): SemanticStructuralSymbolRef {
  return {
    symbolId: computeCanonicalSymbolId({
      filePath,
      scopePath: [],
      kind,
      name,
      overloadIndex: 0,
    }),
    filePath,
    kind,
    name,
    startLine,
    startColumn,
    endLine,
    endColumn,
  };
}

function runWorkerInMemory(
  overrides: Partial<SemanticSubprocessRequest> & {
    sourceFiles: SemanticSubprocessRequest['sourceFiles'];
  },
) {
  const versionInfo = getSemanticAdapterVersionInfo();
  const req: SemanticSubprocessRequest = {
    projectKey: 'tsconfig.json',
    configPath: 'tsconfig.json',
    expectedSemanticVersionHash: versionInfo.semanticVersionHash,
    compilerOptions: {
      strict: true,
      target: 9, // ES2022
      module: 99, // ESNext
      moduleResolution: 100, // Bundler
      baseUrl: '/__forgelens_repo__',
      paths: {
        '@app/*': ['src/*'],
        '@multi/*': ['src/a/*', 'src/b/*'],
      },
    },
    configFiles: [
      {
        path: 'package.json',
        objectSha: SHA_2,
        content: JSON.stringify({
          name: 'app',
          dependencies: { zod: '^3.23.0', 'typed-pkg': '^1.0.0' },
        }),
      },
      {
        path: 'packages/shared/package.json',
        objectSha: SHA_2,
        content: JSON.stringify({
          name: '@repo/shared',
          exports: {
            '.': './src/index.ts',
            './utils': './src/utils.ts',
          },
        }),
      },
    ],
    structuralSymbols: [],
    limits: DEFAULT_SEMANTIC_RESOURCE_LIMITS,
    ...overrides,
  };
  return executeSemanticSubprocessRequest(JSON.stringify(req));
}

describe('Module resolution & import/export binding extraction (real TS Compiler API)', () => {
  it('resolves relative, index, path-alias, workspace package exports, builtins, declared external, and undeclared bare specifiers', () => {
    const helperSym = makeSym('src/helper.ts', 'FUNCTION', 'helperFn', 1, 1, 1, 35);
    const indexSym = makeSym('src/dir/index.ts', 'CONSTANT', 'dirVal', 1, 14, 1, 24);
    const sharedSym = makeSym(
      'packages/shared/src/utils.ts',
      'FUNCTION',
      'sharedUtil',
      1,
      1,
      1,
      37,
    );

    const res = runWorkerInMemory({
      sourceFiles: [
        {
          path: 'src/helper.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export function helperFn() { return 1; }\n',
        },
        {
          path: 'src/dir/index.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export const dirVal = 42;\n',
        },
        {
          path: 'packages/shared/src/index.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export const rootShared = true;\n',
        },
        {
          path: 'packages/shared/src/utils.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export function sharedUtil() { return 2; }\n',
        },
        {
          path: 'node_modules/typed-pkg/index.d.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export declare function typedHelper(): string;\n',
        },
        {
          path: 'src/consumer.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            "import './side-effect';",
            "import { helperFn as h } from './helper';",
            "import { dirVal } from './dir';",
            "import { helperFn } from '@app/helper';",
            "import { sharedUtil } from '@repo/shared/utils';",
            "import { missingWs } from '@repo/shared/missing';",
            "import { z } from 'zod';",
            "import { typedHelper } from 'typed-pkg';",
            "import fs from 'node:fs';",
            "import { ghost } from 'ghost-undeclared-pkg';",
            "import { nope } from './does-not-exist';",
            'export { h, dirVal, sharedUtil, z, typedHelper, fs, ghost, nope, missingWs };',
          ].join('\n'),
        },
      ],
      structuralSymbols: [helperSym, indexSym, sharedSym],
    });

    expect(res.status).toBe('FULL');

    const bySpec = new Map(
      res.moduleResolutions
        .filter((m) => m.sourceFilePath === 'src/consumer.ts')
        .map((m) => [m.rawSpecifier, m]),
    );

    expect(bySpec.get('./side-effect')).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'SIDE_EFFECT_IMPORT',
      resolvedTargetPath: null,
    });
    expect(bySpec.get('./helper')).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'RELATIVE_MODULE_RESOLVED',
      resolvedTargetPath: 'src/helper.ts',
    });
    expect(bySpec.get('./dir')).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'RELATIVE_MODULE_RESOLVED',
      resolvedTargetPath: 'src/dir/index.ts',
    });
    expect(bySpec.get('@app/helper')).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'PATH_ALIAS_RESOLVED',
      resolvedTargetPath: 'src/helper.ts',
    });
    expect(bySpec.get('@repo/shared/utils')).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'WORKSPACE_PACKAGE_RESOLVED',
      resolvedTargetPath: 'packages/shared/src/utils.ts',
    });
    expect(bySpec.get('@repo/shared/missing')).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_WORKSPACE_PACKAGE',
      resolvedTargetPath: null,
    });
    expect(bySpec.get('zod')).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'DECLARED_PACKAGE_DEPENDENCY',
      externalPackage: null,
      declaredPackage: 'zod',
      resolvedTargetPath: null,
    });
    expect(bySpec.get('typed-pkg')).toMatchObject({
      resolutionStatus: 'RESOLVED_EXTERNAL',
      resolutionReason: 'EXTERNAL_DECLARATION_RESOLVED',
      externalPackage: 'typed-pkg',
      declaredPackage: 'typed-pkg',
      resolvedTargetPath: null,
    });
    expect(bySpec.get('node:fs')).toMatchObject({
      resolutionStatus: 'RESOLVED_EXTERNAL',
      resolutionReason: 'NODE_BUILTIN_MODULE',
      externalPackage: 'node:fs',
      declaredPackage: null,
      resolvedTargetPath: null,
    });
    expect(bySpec.get('ghost-undeclared-pkg')).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_BARE_SPECIFIER',
      externalPackage: null,
      resolvedTargetPath: null,
    });
    expect(bySpec.get('./does-not-exist')).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_RELATIVE_MODULE',
      resolvedTargetPath: null,
    });

    const importEdges = res.symbolEdges.filter(
      (e) => e.sourceFilePath === 'src/consumer.ts' && e.edgeKind === 'IMPORTS_SYMBOL',
    );
    const aliasedHelperEdge = importEdges.find((e) => e.rawName === 'h');
    expect(aliasedHelperEdge).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'ALIASED_EXPORT_RESOLVED',
      targetFilePath: 'src/helper.ts',
      targetSymbolId: helperSym.symbolId,
    });
    const zodEdge = importEdges.find((e) => e.rawName === 'z');
    expect(zodEdge).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'MISSING_EXTERNAL_TYPES',
      externalPackage: null,
      targetSymbolId: null,
    });
    const typedPkgEdge = importEdges.find((e) => e.rawName === 'typedHelper');
    expect(typedPkgEdge).toMatchObject({
      resolutionStatus: 'RESOLVED_EXTERNAL',
      resolutionReason: 'EXTERNAL_DECLARATION_RESOLVED',
      externalPackage: 'typed-pkg',
      targetSymbolId: null,
    });
    const ghostEdge = importEdges.find((e) => e.rawName === 'ghost');
    expect(ghostEdge).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_BARE_SPECIFIER',
      externalPackage: null,
      targetSymbolId: null,
    });
  }, 15_000);

  it('handles re-export chains, export * ambiguity, circular re-exports, unaligned symbols, UTF-16 Unicode spans, and edge limits', () => {
    const targetSym = makeSym('src/origin.ts', 'FUNCTION', 'café', 1, 10, 1, 44);

    const res = runWorkerInMemory({
      sourceFiles: [
        {
          path: 'src/origin.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content:
            '/* 🚀 */ export function café() { return 1; }\nexport function unalignedFn() { return 2; }\n',
        },
        {
          path: 'src/barrel.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "export { café as startRocket, unalignedFn } from './origin';\n",
        },
        {
          path: 'src/starA.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export const conflictName = 1;\n',
        },
        {
          path: 'src/starB.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export const conflictName = 2;\n',
        },
        {
          path: 'src/starBarrel.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "export * from './starA';\nexport * from './starB';\n",
        },
        {
          path: 'src/circA.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "export { loopVal } from './circB';\n",
        },
        {
          path: 'src/circB.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "export { loopVal } from './circA';\n",
        },
        {
          path: 'src/app.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            "import { startRocket, unalignedFn } from './barrel';",
            "import { startRocket as secondRef } from './barrel';",
            'export { startRocket, secondRef, unalignedFn };',
          ].join('\n'),
        },
      ],
      structuralSymbols: [targetSym],
    });

    // Re-export chain resolves through barrel to origin symbolId
    const appStartEdges = res.symbolEdges.filter(
      (e) =>
        e.sourceFilePath === 'src/app.ts' &&
        e.edgeKind === 'IMPORTS_SYMBOL' &&
        (e.rawName === 'startRocket' || e.rawName === 'secondRef'),
    );
    expect(appStartEdges).toHaveLength(2);
    expect(appStartEdges[0]!.targetSymbolId).toBe(targetSym.symbolId);
    expect(appStartEdges[1]!.targetSymbolId).toBe(targetSym.symbolId);
    // Distinct call/import locations produce distinct deterministic edgeIds
    expect(appStartEdges[0]!.edgeId).not.toBe(appStartEdges[1]!.edgeId);

    // Unaligned structural symbol stays UNRESOLVED instead of inventing a symbolId
    const unalignedEdge = res.symbolEdges.find(
      (e) => e.sourceFilePath === 'src/app.ts' && e.rawName === 'unalignedFn',
    );
    expect(unalignedEdge).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_SYMBOL_ALIGNMENT',
      targetSymbolId: null,
    });

    // Export * ambiguity detected
    const ambStarEdges = res.symbolEdges.filter(
      (e) =>
        e.sourceFilePath === 'src/starBarrel.ts' &&
        e.resolutionStatus === 'AMBIGUOUS' &&
        e.resolutionReason === 'AMBIGUOUS_EXPORT_STAR',
    );
    expect(ambStarEdges.length).toBeGreaterThanOrEqual(1);
    expect(ambStarEdges[0]!.rawName).toBe('conflictName');

    // Circular re-export detected without infinite loop
    const circEdge = res.symbolEdges.find(
      (e) => e.sourceFilePath === 'src/circA.ts' && e.rawName === 'loopVal',
    );
    expect(circEdge).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      targetSymbolId: null,
    });
    expect(['REEXPORT_CYCLE', 'UNRESOLVED_EXPORT_BINDING']).toContain(circEdge?.resolutionReason);

    // Truncation degrades project deterministically when maxEdgesPerFile is exceeded
    const truncated = runWorkerInMemory({
      sourceFiles: [
        {
          path: 'src/many.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "import { a, b, c } from './defs';\nexport { a, b, c };\n",
        },
        {
          path: 'src/defs.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: 'export const a = 1; export const b = 2; export const c = 3;\n',
        },
      ],
      limits: { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, maxEdgesPerFile: 2 },
    });
    expect(truncated.status).toBe('DEGRADED');
    expect(truncated.failureReason).toBe('SEMANTIC_EDGE_LIMIT_EXCEEDED');
    expect(truncated.diagnostics.some((d) => d.code === 'SEMANTIC_EDGE_LIMIT_EXCEEDED')).toBe(true);
  }, 15_000);

  it('produces identical edgeIds and ordering across repeated runs and preserves DEGRADED limit failure through subprocess runner', async () => {
    const targetSym = makeSym('src/defs.ts', 'CONSTANT', 'alpha', 1, 14, 1, 23);
    const input = {
      sourceFiles: [
        {
          path: 'src/defs.ts',
          objectSha: SHA_1,
          language: 'typescript' as const,
          content: 'export const alpha = 1;\nexport const beta = 2;\n',
        },
        {
          path: 'src/use.ts',
          objectSha: SHA_1,
          language: 'typescript' as const,
          content: "import { alpha, beta } from './defs';\nexport { alpha, beta };\n",
        },
      ],
      structuralSymbols: [targetSym],
    };

    const run1 = runWorkerInMemory(input);
    const run2 = runWorkerInMemory(input);

    expect(run1.moduleResolutions).toEqual(run2.moduleResolutions);
    expect(run1.symbolEdges).toEqual(run2.symbolEdges);

    // Verify DEGRADED + failureReason preserved end-to-end through isolated subprocess runner
    const versionInfo = getSemanticAdapterVersionInfo();
    const subRes = await runSemanticSubprocess({
      request: {
        projectKey: 'tsconfig.json',
        configPath: 'tsconfig.json',
        expectedSemanticVersionHash: versionInfo.semanticVersionHash,
        compilerOptions: { strict: true, target: 9, module: 99, moduleResolution: 100 },
        sourceFiles: [
          {
            path: 'src/defs.ts',
            objectSha: SHA_1,
            language: 'typescript',
            content: 'export const a = 1; export const b = 2; export const c = 3;\n',
          },
          {
            path: 'src/many.ts',
            objectSha: SHA_1,
            language: 'typescript',
            content: "import { a, b, c } from './defs';\nexport { a, b, c };\n",
          },
        ],
        configFiles: [{ path: 'tsconfig.json', objectSha: SHA_2, content: '{}' }],
        structuralSymbols: [],
        limits: { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, maxEdgesPerFile: 2 },
      },
    });
    expect(subRes.status).toBe('DEGRADED');
    expect(subRes.failureReason).toBe('SEMANTIC_EDGE_LIMIT_EXCEEDED');
    expect(subRes.symbolEdges.length).toBeLessThanOrEqual(2);
  }, 20_000);
});
