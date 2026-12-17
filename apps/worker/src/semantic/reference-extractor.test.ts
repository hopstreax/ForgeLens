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
  options?: { scopePath?: string[]; overloadIndex?: number },
): SemanticStructuralSymbolRef {
  return {
    symbolId: computeCanonicalSymbolId({
      filePath,
      scopePath: options?.scopePath ?? [],
      kind,
      name,
      overloadIndex: options?.overloadIndex ?? 0,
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

function runWorker(
  sourceFiles: SemanticSubprocessRequest['sourceFiles'],
  structuralSymbols: SemanticStructuralSymbolRef[],
  overrides?: Partial<SemanticSubprocessRequest>,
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
    },
    configFiles: [{ path: 'tsconfig.json', objectSha: SHA_2, content: '{}' }],
    sourceFiles,
    structuralSymbols,
    limits: DEFAULT_SEMANTIC_RESOURCE_LIMITS,
    ...overrides,
  };
  return executeSemanticSubprocessRequest(JSON.stringify(req));
}

describe('Stage 2.2D Call Graph, Reference, Type, and Inheritance Extraction', () => {
  it('extracts CALLS across direct, cross-file, alias, re-export, namespace, method, constructor, recursive, overload, and dynamic/union calls', () => {
    const helperSym = makeSym('src/origin.ts', 'FUNCTION', 'helper', 1, 1, 1, 33);
    const factSym = makeSym('src/origin.ts', 'FUNCTION', 'fact', 2, 1, 2, 79);
    const overloadStrSym = makeSym('src/origin.ts', 'FUNCTION', 'parse', 3, 1, 3, 35, {
      overloadIndex: 0,
    });
    const overloadNumSym = makeSym('src/origin.ts', 'FUNCTION', 'parse', 4, 1, 4, 35, {
      overloadIndex: 1,
    });
    const serviceClsSym = makeSym('src/service.ts', 'CLASS', 'Service', 1, 1, 4, 2);
    const serviceMethodSym = makeSym('src/service.ts', 'METHOD', 'run', 2, 3, 2, 34, {
      scopePath: ['CLASS:Service#0'],
    });
    const ifaceSym = makeSym('src/service.ts', 'INTERFACE', 'Runnable', 5, 1, 5, 34);
    const ifaceRunSym = makeSym('src/service.ts', 'METHOD', 'run', 5, 29, 5, 41, {
      scopePath: ['INTERFACE:Runnable#0'],
    });
    const mainSym = makeSym('src/caller.ts', 'FUNCTION', 'main', 5, 1, 17, 2);

    const res = runWorker(
      [
        {
          path: 'src/origin.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            'export function helper() { return 1; }',
            'export function fact(n: number): number { return n <= 1 ? 1 : n * fact(n - 1); }',
            'export function parse(x: string): string;',
            'export function parse(x: number): number;',
            'export function parse(x: string | number) { return x; }',
          ].join('\n'),
        },
        {
          path: 'src/barrel.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: "export { helper as barrelHelper } from './origin';\n",
        },
        {
          path: 'src/service.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            'export class Service {',
            '  run(): number { return 42; }',
            '  val = 7;',
            '}',
            'export interface Runnable { run(): void; }',
            'export class Alpha implements Runnable { run() {} }',
            'export class Beta implements Runnable { run() {} }',
          ].join('\n'),
        },
        {
          path: 'src/caller.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            "import { helper as aliasedHelper, fact, parse } from './origin';",
            "import { barrelHelper } from './barrel';",
            "import * as nsOrigin from './origin';",
            "import { Service, type Runnable, Alpha, Beta } from './service';",
            'export function main(cb: () => void, dyn: any, key: string, u: Alpha | Beta, r: Runnable) {',
            '  aliasedHelper();',
            '  barrelHelper();',
            '  nsOrigin.helper();',
            '  fact(3);',
            '  parse("hi");',
            '  parse(10);',
            '  const svc = new Service();',
            '  svc.run();',
            '  cb();',
            '  dyn.anything();',
            '  (svc as unknown as Record<string, () => void>)[key]();',
            '  u.run();',
            '  r.run();',
            '}',
          ].join('\n'),
        },
      ],
      [
        helperSym,
        factSym,
        overloadStrSym,
        overloadNumSym,
        serviceClsSym,
        serviceMethodSym,
        ifaceSym,
        ifaceRunSym,
        mainSym,
      ],
    );

    expect(res.status).toBe('FULL');

    const callerCalls = res.symbolEdges.filter(
      (e) => e.sourceFilePath === 'src/caller.ts' && e.edgeKind === 'CALLS',
    );
    const originCalls = res.symbolEdges.filter(
      (e) => e.sourceFilePath === 'src/origin.ts' && e.edgeKind === 'CALLS',
    );

    // Recursive call inside fact()
    expect(originCalls.find((e) => e.rawName === 'fact')).toMatchObject({
      sourceSymbolId: factSym.symbolId,
      targetSymbolId: factSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });

    // Aliased import, barrel re-export, namespace member call
    expect(callerCalls.find((e) => e.rawName === 'aliasedHelper')).toMatchObject({
      sourceSymbolId: mainSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    expect(callerCalls.find((e) => e.rawName === 'barrelHelper')).toMatchObject({
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    expect(callerCalls.find((e) => e.rawName === 'helper' && e.startLine === 8)).toMatchObject({
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'NAMESPACE_MEMBER_RESOLVED',
    });

    // Overloads resolved to distinct overload symbolIds
    const parseCalls = callerCalls.filter((e) => e.rawName === 'parse');
    expect(parseCalls).toHaveLength(2);
    expect(parseCalls[0]!.targetSymbolId).toBe(overloadStrSym.symbolId);
    expect(parseCalls[1]!.targetSymbolId).toBe(overloadNumSym.symbolId);
    expect(parseCalls[0]!.resolutionReason).toBe('RESOLVED_OVERLOAD');

    // Constructor call & method call
    expect(callerCalls.find((e) => e.rawName === 'Service')).toMatchObject({
      targetSymbolId: serviceClsSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'CONSTRUCTOR_CALL_RESOLVED',
    });
    const svcRunCall = callerCalls.find((e) => e.rawName === 'run' && e.startLine === 13);
    expect(svcRunCall).toMatchObject({
      targetSymbolId: serviceMethodSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    // Ensure svc.run() did NOT also emit a duplicate REFERENCES edge for 'run'
    const dupRunRef = res.symbolEdges.find(
      (e) =>
        e.sourceFilePath === 'src/caller.ts' &&
        e.edgeKind === 'REFERENCES' &&
        e.rawName === 'run' &&
        e.startLine === 13,
    );
    expect(dupRunRef).toBeUndefined();

    // Dynamic / callback / any / union dispatch
    expect(callerCalls.find((e) => e.rawName === 'cb')).toMatchObject({
      resolutionStatus: 'DYNAMIC',
      resolutionReason: 'CALLBACK_PARAMETER',
      targetSymbolId: null,
    });
    expect(callerCalls.find((e) => e.rawName === 'anything')).toMatchObject({
      resolutionStatus: 'DYNAMIC',
      resolutionReason: 'ANY_RECEIVER',
      targetSymbolId: null,
    });
    expect(callerCalls.find((e) => e.startLine === 16)).toMatchObject({
      resolutionStatus: 'DYNAMIC',
      resolutionReason: 'DYNAMIC_DISPATCH',
      targetSymbolId: null,
    });
    // u.run() on Alpha | Beta -> distinct concrete methods -> DYNAMIC
    expect(callerCalls.find((e) => e.rawName === 'run' && e.startLine === 17)).toMatchObject({
      resolutionStatus: 'DYNAMIC',
      resolutionReason: 'DYNAMIC_DISPATCH',
      targetSymbolId: null,
    });
    // r.run() on Runnable interface -> resolves to interface declaration Runnable.run
    expect(callerCalls.find((e) => e.rawName === 'run' && e.startLine === 18)).toMatchObject({
      resolutionStatus: 'RESOLVED_INTERNAL',
      targetSymbolId: ifaceRunSym.symbolId,
    });
  }, 15_000);

  it('extracts REFERENCES, TYPE_REFERENCES, EXTENDS, IMPLEMENTS, and enforces determinism & edge limits', () => {
    const cfgSym = makeSym('src/types.ts', 'CONSTANT', 'DEFAULT_CFG', 1, 14, 1, 41);
    const cfgPropSym = makeSym('src/types.ts', 'PROPERTY', 'timeout', 1, 30, 1, 40, {
      scopePath: ['CONSTANT:DEFAULT_CFG#0'],
    });
    const userIfaceSym = makeSym('src/types.ts', 'INTERFACE', 'User', 2, 1, 2, 34);
    const boxTypeSym = makeSym('src/types.ts', 'TYPE_ALIAS', 'Box', 3, 1, 3, 35);
    const baseClsSym = makeSym('src/types.ts', 'CLASS', 'BaseModel', 4, 1, 4, 25);
    const ifaceASym = makeSym('src/types.ts', 'INTERFACE', 'Serializable', 5, 1, 5, 39);
    const ifaceBSym = makeSym('src/types.ts', 'INTERFACE', 'Auditable', 6, 1, 6, 36);
    const derivedSym = makeSym('src/consumer.ts', 'CLASS', 'AdminUser', 3, 1, 10, 2);

    const files = [
      {
        path: 'src/types.ts',
        objectSha: SHA_1,
        language: 'typescript' as const,
        content: [
          'export const DEFAULT_CFG = { timeout: 100 };',
          'export interface User { id: string; }',
          'export type Box<T> = { value: T };',
          'export class BaseModel {}',
          'export interface Serializable { ok(): void; }',
          'export interface Auditable { audit(): void; }',
        ].join('\n'),
      },
      {
        path: 'src/consumer.ts',
        objectSha: SHA_1,
        language: 'typescript' as const,
        content: [
          "import { DEFAULT_CFG as cfg, type User, type Box, BaseModel, type Serializable, type Auditable } from './types';",
          "import * as typesNs from './types';",
          '/* 🚀 */ export class AdminUser extends BaseModel implements Serializable, Auditable {',
          '  ok() {}',
          '  audit() {}',
          '  load(u: Box<User>, k: string): Promise<typesNs.User> {',
          '    const t = cfg.timeout;',
          '    const d = (cfg as Record<string, unknown>)[k];',
          '    const snap: typeof cfg = cfg;',
          '    return Promise.resolve({ id: String(t ?? d ?? snap.timeout) });',
          '  }',
          '}',
        ].join('\n'),
      },
      {
        path: 'src/broken.ts',
        objectSha: SHA_1,
        language: 'typescript' as const,
        content: 'export class Broken extends MissingBase {}\n',
      },
    ];
    const syms = [
      cfgSym,
      cfgPropSym,
      userIfaceSym,
      boxTypeSym,
      baseClsSym,
      ifaceASym,
      ifaceBSym,
      derivedSym,
    ];

    const res1 = runWorker(files, syms);
    const res2 = runWorker(files, syms);

    expect(res1.status).toBe('FULL');
    expect(res1.symbolEdges).toEqual(res2.symbolEdges);

    const consumerEdges = res1.symbolEdges.filter((e) => e.sourceFilePath === 'src/consumer.ts');

    // EXTENDS & IMPLEMENTS (and not duplicated as TYPE_REFERENCES)
    expect(
      consumerEdges.find((e) => e.edgeKind === 'EXTENDS' && e.rawName === 'BaseModel'),
    ).toMatchObject({
      sourceSymbolId: derivedSym.symbolId,
      targetSymbolId: baseClsSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    const implEdges = consumerEdges.filter((e) => e.edgeKind === 'IMPLEMENTS');
    expect(implEdges.map((e) => e.targetSymbolId).sort()).toEqual(
      [ifaceASym.symbolId, ifaceBSym.symbolId].sort(),
    );
    expect(
      consumerEdges.find((e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'BaseModel'),
    ).toBeUndefined();

    // Unresolved base class
    expect(
      res1.symbolEdges.find(
        (e) => e.sourceFilePath === 'src/broken.ts' && e.edgeKind === 'EXTENDS',
      ),
    ).toMatchObject({
      resolutionStatus: 'UNRESOLVED',
      resolutionReason: 'UNRESOLVED_BASE_TYPE',
      targetSymbolId: null,
    });

    // TYPE_REFERENCES: Box, User, Promise (TS_LIB), typesNs.User, typeof cfg
    expect(
      consumerEdges.find((e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'Box'),
    ).toMatchObject({ targetSymbolId: boxTypeSym.symbolId, resolutionStatus: 'RESOLVED_INTERNAL' });
    expect(
      consumerEdges.find(
        (e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'User' && e.startColumn < 25,
      ),
    ).toMatchObject({
      targetSymbolId: userIfaceSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    expect(
      consumerEdges.find((e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'Promise'),
    ).toMatchObject({
      resolutionStatus: 'RESOLVED_EXTERNAL',
      resolutionReason: 'TS_LIB_DECLARATION',
    });
    expect(
      consumerEdges.find(
        (e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'User' && e.startColumn > 40,
      ),
    ).toMatchObject({
      targetSymbolId: userIfaceSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'NAMESPACE_MEMBER_RESOLVED',
    });
    expect(
      consumerEdges.find((e) => e.edgeKind === 'TYPE_REFERENCES' && e.rawName === 'cfg'),
    ).toMatchObject({ targetSymbolId: cfgSym.symbolId, resolutionStatus: 'RESOLVED_INTERNAL' });

    // REFERENCES: cfg.timeout + dynamic element access
    expect(
      consumerEdges.find((e) => e.edgeKind === 'REFERENCES' && e.rawName === 'timeout'),
    ).toMatchObject({ targetSymbolId: cfgPropSym.symbolId, resolutionStatus: 'RESOLVED_INTERNAL' });
    expect(
      consumerEdges.find((e) => e.edgeKind === 'REFERENCES' && e.resolutionStatus === 'DYNAMIC'),
    ).toMatchObject({ resolutionReason: 'DYNAMIC_DISPATCH', targetSymbolId: null });

    // Shared edge limit across all kinds degrades project deterministically
    const limited = runWorker(files, syms, {
      limits: { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, maxEdgesPerFile: 3 },
    });
    expect(limited.status).toBe('DEGRADED');
    expect(limited.failureReason).toBe('SEMANTIC_EDGE_LIMIT_EXCEEDED');
  }, 15_000);

  it('covers shorthand properties, arrow/expression/alias variable calls, optional calls, common union & base-class dispatch, and nested ownership', () => {
    const helperSym = makeSym('src/audit.ts', 'FUNCTION', 'helper', 1, 1, 1, 33);
    const arrowSym = makeSym('src/audit.ts', 'CONSTANT', 'arrowFn', 2, 1, 2, 34);
    const exprSym = makeSym('src/audit.ts', 'CONSTANT', 'exprFn', 3, 1, 3, 42);
    const aliasVarSym = makeSym('src/audit.ts', 'CONSTANT', 'aliasVar', 4, 1, 4, 24);
    const baseClsSym = makeSym('src/audit.ts', 'CLASS', 'Base', 5, 1, 7, 2);
    const baseSpeakSym = makeSym('src/audit.ts', 'METHOD', 'speak', 6, 3, 6, 20, {
      scopePath: ['CLASS:Base#0'],
    });
    const propSym = makeSym('src/audit.ts', 'PROPERTY', 'initVal', 9, 3, 9, 21, {
      scopePath: ['CLASS:Derived#0'],
    });
    const outerSym = makeSym('src/audit.ts', 'FUNCTION', 'outer', 14, 1, 28, 2);
    const innerSym = makeSym('src/audit.ts', 'FUNCTION', 'inner', 15, 3, 17, 4, {
      scopePath: ['FUNCTION:outer#0'],
    });

    const res = runWorker(
      [
        {
          path: 'src/audit.ts',
          objectSha: SHA_1,
          language: 'typescript',
          content: [
            'export function helper() { return 1; }',
            'const arrowFn = () => helper();',
            'const exprFn = function () { return 2; };',
            'const aliasVar = helper;',
            'class Base {',
            '  speak(): void {}',
            '}',
            'class Derived extends Base {',
            '  initVal = helper();',
            '  override speak(): void {}',
            '}',
            'class SubA extends Base {}',
            'class SubB extends Base {}',
            'export function outer(opt?: () => void) {',
            '  function inner() {',
            '    return helper();',
            '  }',
            '  const b: Base = new Derived();',
            '  b.speak();',
            '  const u: SubA | SubB = new SubA();',
            '  u.speak();',
            '  arrowFn();',
            '  exprFn();',
            '  aliasVar();',
            '  opt?.();',
            '  const obj = { helper, literalKey: 1 };',
            '  return { obj, inner };',
            '}',
          ].join('\n'),
        },
      ],
      [
        helperSym,
        arrowSym,
        exprSym,
        aliasVarSym,
        baseClsSym,
        baseSpeakSym,
        propSym,
        outerSym,
        innerSym,
      ],
    );

    expect(res.status).toBe('FULL');
    const edges = res.symbolEdges;

    // Arrow function & function expression variable calls resolve to their CONSTANT symbols
    expect(edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'arrowFn')).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: arrowSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    expect(edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'exprFn')).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: exprSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    // `aliasVar()` resolves via TypeChecker signature directly to `helper`'s FunctionDeclaration
    expect(edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'aliasVar')).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    // `const aliasVar = helper` emits REFERENCES -> helper
    expect(
      edges.find((e) => e.edgeKind === 'REFERENCES' && e.rawName === 'helper' && e.startLine === 4),
    ).toMatchObject({
      sourceSymbolId: aliasVarSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });

    // Optional call on parameter -> DYNAMIC (CALLBACK_PARAMETER)
    expect(edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'opt')).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      resolutionStatus: 'DYNAMIC',
      resolutionReason: 'CALLBACK_PARAMETER',
    });

    // Base-class typed receiver resolves statically to Base.speak (not runtime Derived.speak)
    expect(
      edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'speak' && e.startLine === 19),
    ).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: baseSpeakSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });

    // Common union member `(SubA | SubB).speak()` -> RESOLVED_INTERNAL (COMMON_UNION_MEMBER)
    expect(
      edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'speak' && e.startLine === 21),
    ).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: baseSpeakSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
      resolutionReason: 'COMMON_UNION_MEMBER',
    });

    // Nested function inner() owns helper() call (not outer)
    expect(
      edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'helper' && e.startLine === 16),
    ).toMatchObject({
      sourceSymbolId: innerSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });

    // Property initializer owns helper() call
    expect(
      edges.find((e) => e.edgeKind === 'CALLS' && e.rawName === 'helper' && e.startLine === 9),
    ).toMatchObject({
      sourceSymbolId: propSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });

    // Shorthand property `{ helper }` resolves to helperSym; object key `literalKey` is NOT emitted
    expect(
      edges.find(
        (e) => e.edgeKind === 'REFERENCES' && e.rawName === 'helper' && e.startLine === 26,
      ),
    ).toMatchObject({
      sourceSymbolId: outerSym.symbolId,
      targetSymbolId: helperSym.symbolId,
      resolutionStatus: 'RESOLVED_INTERNAL',
    });
    expect(edges.find((e) => e.rawName === 'literalKey')).toBeUndefined();
  }, 15_000);
});
