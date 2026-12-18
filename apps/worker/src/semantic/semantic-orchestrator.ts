import { createHash } from 'node:crypto';
import {
  type ExtractedSemanticEdge,
  ExtractedSemanticEdgeSchema,
  type SemanticEnrichmentStatus,
  type SemanticResourceLimits,
  type SemanticStatusUnitResult,
  type SemanticStructuralSymbolRef,
  type SemanticSubprocessDiagnostic,
  type SemanticSubprocessRequest,
  type SemanticSubprocessResponse,
  SemanticSubprocessResponseSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { Logger } from '@forgelens/logger';
import { GitExecutionError } from '../git/git-exec.js';
import {
  discoverSemanticProjects,
  isSemanticConfigFilePath,
  type PlannedSemanticProject,
  type SemanticConfigDiagnostic,
  type SemanticConfigFileInput,
  type SemanticInventoryFileInput,
} from './project-planner.js';
import {
  computeSemanticProjectInputDigest,
  loadSemanticProjectSnapshot,
  type ReadBlobsFn,
  SemanticSnapshotLimitError,
} from './snapshot-loader.js';
import {
  runSemanticSubprocess,
  type RunSemanticSubprocessOptions,
  SemanticSubprocessError,
} from './subprocess-runner.js';

const PERSIST_CHUNK_SIZE = 1_000;

export class SemanticFenceLostError extends Error {
  constructor() {
    super('Semantic indexing lease ownership lost');
    this.name = 'SemanticFenceLostError';
  }
}

export class SemanticOrchestrationError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'SemanticOrchestrationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export type RunSemanticSubprocessFn = (
  options: RunSemanticSubprocessOptions,
) => Promise<SemanticSubprocessResponse>;

export interface RunSemanticPhaseOptions {
  prisma: PrismaClient;
  logger: Logger;
  indexId: string;
  generationId: string;
  generation: number;
  claimToken: string;
  bareRepoPath: string;
  semanticVersionHash: string;
  limits: SemanticResourceLimits;
  inventoryFiles: SemanticInventoryFileInput[];
  signal: AbortSignal;
  checkControlState: () => void;
  readBlobs: ReadBlobsFn;
  runSubprocess?: RunSemanticSubprocessFn;
  sleep?: (ms: number) => Promise<void>;
  maxLocalRetries?: number;
  retryBackoffBaseMs?: number;
  hasRemainingAttempts?: boolean;
}

export interface RunSemanticPhaseResult {
  projectUnits: SemanticStatusUnitResult[];
}

export function computeSemanticProjectOutputDigest(input: {
  status: SemanticEnrichmentStatus;
  failureReason: string | null;
  symbolEdges: readonly ExtractedSemanticEdge[];
  diagnostics: readonly SemanticSubprocessDiagnostic[];
}): string {
  const sortedEdges = [...input.symbolEdges].sort((a, b) =>
    a.edgeId < b.edgeId ? -1 : a.edgeId > b.edgeId ? 1 : 0,
  );
  const sortedDiagnostics = [...input.diagnostics].sort((a, b) => {
    if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    const lineDiff = (a.startLine ?? 0) - (b.startLine ?? 0);
    if (lineDiff !== 0) return lineDiff;
    const colDiff = (a.startColumn ?? 0) - (b.startColumn ?? 0);
    if (colDiff !== 0) return colDiff;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });

  const canonical = JSON.stringify([
    input.status,
    input.failureReason,
    sortedEdges.map((e) => [
      e.edgeId,
      e.edgeKind,
      e.sourceFilePath,
      e.sourceSymbolId,
      e.targetFilePath,
      e.targetSymbolId,
      e.externalPackage,
      e.rawName,
      e.resolutionStatus,
      e.resolutionReason,
      e.startLine,
      e.startColumn,
      e.endLine,
      e.endColumn,
      e.semanticSource,
    ]),
    sortedDiagnostics.map((d) => [
      d.filePath,
      d.severity,
      d.code,
      d.message,
      d.startLine,
      d.startColumn,
    ]),
  ]);

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function toSubprocessDiagnostics(
  diags: readonly SemanticConfigDiagnostic[],
): SemanticSubprocessDiagnostic[] {
  return diags.map((d) => ({
    filePath: d.filePath,
    severity: d.severity,
    code: d.code,
    message: d.message,
    startLine: null,
    startColumn: null,
  }));
}

interface FailedSemanticConfigFile {
  path: string;
  objectSha: string;
  dir: string;
  isTsOrJsConfig: boolean;
  code: string;
  message: string;
}

function getPosixParentDir(repoPath: string): string {
  const idx = repoPath.lastIndexOf('/');
  return idx === -1 ? '' : repoPath.slice(0, idx);
}

function isTsOrJsConfigFileName(repoPath: string): boolean {
  const idx = repoPath.lastIndexOf('/');
  const base = (idx === -1 ? repoPath : repoPath.slice(idx + 1)).toLowerCase();
  return /^tsconfig(\..+)?\.json$/i.test(base) || /^jsconfig(\..+)?\.json$/i.test(base);
}

function isPathInsideDir(filePath: string, dir: string): boolean {
  if (dir === '') return true;
  return filePath === dir || filePath.startsWith(`${dir}/`);
}

async function loadSemanticConfigFiles(options: {
  inventoryFiles: readonly SemanticInventoryFileInput[];
  bareRepoPath: string;
  limits: SemanticResourceLimits;
  signal: AbortSignal;
  readBlobs: ReadBlobsFn;
  checkControlState: () => void;
}): Promise<{
  configFiles: SemanticConfigFileInput[];
  failedConfigs: FailedSemanticConfigFile[];
}> {
  const candidates = options.inventoryFiles
    .filter((f) => f.included && isSemanticConfigFilePath(f.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const configFiles: SemanticConfigFileInput[] = [];
  const failedConfigs: FailedSemanticConfigFile[] = [];
  if (candidates.length === 0) {
    return { configFiles, failedConfigs };
  }

  const eligibleCandidates: SemanticInventoryFileInput[] = [];
  for (const c of candidates) {
    if (c.sizeBytes !== null && c.sizeBytes > options.limits.maxFileBytes) {
      failedConfigs.push({
        path: c.path,
        objectSha: c.objectSha,
        dir: getPosixParentDir(c.path),
        isTsOrJsConfig: isTsOrJsConfigFileName(c.path),
        code: 'SEMANTIC_CONFIG_TOO_LARGE',
        message: `Config file '${c.path}' size ${c.sizeBytes} exceeds maxFileBytes ${options.limits.maxFileBytes}`,
      });
      continue;
    }
    eligibleCandidates.push(c);
  }

  if (eligibleCandidates.length === 0) {
    return { configFiles, failedConfigs };
  }

  const uniqueShas = [...new Set(eligibleCandidates.map((c) => c.objectSha))];
  const blobMap = new Map<string, string>();
  const failedBySha = new Map<string, { code: string; message: string }>();

  try {
    options.checkControlState();
    const blobs = await options.readBlobs({
      repoPath: options.bareRepoPath,
      objectShas: uniqueShas,
      maxBlobBytes: options.limits.maxFileBytes,
      maxTotalBytes: options.limits.maxProjectBytes,
      timeoutMs: options.limits.projectTimeoutMs,
      signal: options.signal,
    });
    for (const b of blobs) {
      if (b.sizeBytes > options.limits.maxFileBytes) {
        failedBySha.set(b.objectSha, {
          code: 'SEMANTIC_CONFIG_TOO_LARGE',
          message: `Config blob size ${b.sizeBytes} exceeds maxFileBytes ${options.limits.maxFileBytes}`,
        });
      } else {
        blobMap.set(b.objectSha, b.content);
      }
    }
  } catch (err) {
    if (err instanceof GitExecutionError && err.code === 'GIT_BLOB_READ_ABORTED') {
      throw err;
    }
    if (err instanceof GitExecutionError && err.retryable) {
      throw err;
    }
    // Fall back per-config blob so one bad config file does not abort all projects
    for (const c of eligibleCandidates) {
      if (blobMap.has(c.objectSha) || failedBySha.has(c.objectSha)) continue;
      options.checkControlState();
      try {
        const [single] = await options.readBlobs({
          repoPath: options.bareRepoPath,
          objectShas: [c.objectSha],
          maxBlobBytes: options.limits.maxFileBytes,
          maxTotalBytes: options.limits.maxFileBytes,
          timeoutMs: options.limits.projectTimeoutMs,
          signal: options.signal,
        });
        if (single) {
          if (single.sizeBytes > options.limits.maxFileBytes) {
            failedBySha.set(c.objectSha, {
              code: 'SEMANTIC_CONFIG_TOO_LARGE',
              message: `Config blob size ${single.sizeBytes} exceeds maxFileBytes ${options.limits.maxFileBytes}`,
            });
          } else {
            blobMap.set(c.objectSha, single.content);
          }
        }
      } catch (singleErr) {
        if (singleErr instanceof GitExecutionError && singleErr.code === 'GIT_BLOB_READ_ABORTED') {
          throw singleErr;
        }
        if (singleErr instanceof GitExecutionError && singleErr.retryable) {
          throw singleErr;
        }
        failedBySha.set(c.objectSha, {
          code:
            singleErr instanceof GitExecutionError ? singleErr.code : 'SEMANTIC_CONFIG_READ_ERROR',
          message:
            singleErr instanceof Error
              ? singleErr.message.slice(0, 500)
              : 'Config blob read failed',
        });
      }
    }
  }

  for (const c of eligibleCandidates) {
    const content = blobMap.get(c.objectSha);
    if (content !== undefined) {
      configFiles.push({
        path: c.path,
        objectSha: c.objectSha,
        content,
      });
    } else {
      const failure = failedBySha.get(c.objectSha) ?? {
        code: 'SEMANTIC_CONFIG_MISSING',
        message: `Config blob ${c.objectSha} for '${c.path}' was not returned by Git blob reader`,
      };
      failedConfigs.push({
        path: c.path,
        objectSha: c.objectSha,
        dir: getPosixParentDir(c.path),
        isTsOrJsConfig: isTsOrJsConfigFileName(c.path),
        code: failure.code,
        message: failure.message,
      });
    }
  }

  return { configFiles, failedConfigs };
}

async function persistProjectOutcomeAtomically(options: {
  prisma: PrismaClient;
  indexId: string;
  generationId: string;
  generation: number;
  claimToken: string;
  projectKey: string;
  configPath: string | null;
  semanticVersionHash: string;
  inputDigest: string;
  status: SemanticEnrichmentStatus;
  failureReason: string | null;
  fileCount: number;
  durationMs: number;
  symbolEdges: readonly ExtractedSemanticEdge[];
  diagnostics: readonly SemanticSubprocessDiagnostic[];
  knownSymbolIds: ReadonlySet<string>;
}): Promise<SemanticStatusUnitResult> {
  const normalizedFailureReason =
    options.status === 'DEGRADED'
      ? (options.failureReason?.trim() || 'SEMANTIC_PROJECT_DEGRADED').slice(0, 500)
      : null;

  for (const edge of options.symbolEdges) {
    const parsedEdge = ExtractedSemanticEdgeSchema.parse(edge);
    if (
      parsedEdge.sourceSymbolId !== null &&
      !options.knownSymbolIds.has(parsedEdge.sourceSymbolId)
    ) {
      throw new SemanticOrchestrationError(
        'SEMANTIC_INVALID_EDGE_SYMBOL',
        `Semantic edge ${parsedEdge.edgeId} references unknown sourceSymbolId ${parsedEdge.sourceSymbolId}`,
        false,
      );
    }
    if (
      parsedEdge.targetSymbolId !== null &&
      !options.knownSymbolIds.has(parsedEdge.targetSymbolId)
    ) {
      throw new SemanticOrchestrationError(
        'SEMANTIC_INVALID_EDGE_SYMBOL',
        `Semantic edge ${parsedEdge.edgeId} references unknown targetSymbolId ${parsedEdge.targetSymbolId}`,
        false,
      );
    }
  }

  const outputDigest = computeSemanticProjectOutputDigest({
    status: options.status,
    failureReason: normalizedFailureReason,
    symbolEdges: options.symbolEdges,
    diagnostics: options.diagnostics,
  });

  return options.prisma.$transaction(async (tx) => {
    const owned = await tx.repositoryIndexGeneration.updateMany({
      where: {
        id: options.generationId,
        status: 'RUNNING',
        claimToken: options.claimToken,
      },
      data: { updatedAt: new Date() },
    });
    if (owned.count !== 1) {
      throw new SemanticFenceLostError();
    }

    const existing = await tx.repositorySemanticProject.findUnique({
      where: {
        indexId_generation_projectKey: {
          indexId: options.indexId,
          generation: options.generation,
          projectKey: options.projectKey,
        },
      },
    });
    if (existing) {
      if (
        existing.inputDigest === options.inputDigest &&
        existing.semanticVersionHash === options.semanticVersionHash
      ) {
        return {
          key: existing.projectKey,
          status: existing.status,
          failureReason: existing.failureReason,
        };
      }
      throw new SemanticOrchestrationError(
        'SEMANTIC_PROJECT_CONFLICT',
        `Conflicting semantic project ledger for index=${options.indexId} gen=${options.generation} project=${options.projectKey}`,
        false,
      );
    }

    for (let i = 0; i < options.symbolEdges.length; i += PERSIST_CHUNK_SIZE) {
      const chunk = options.symbolEdges.slice(i, i + PERSIST_CHUNK_SIZE);
      await tx.repositorySymbolEdge.createMany({
        data: chunk.map((e) => ({
          indexId: options.indexId,
          generation: options.generation,
          edgeId: e.edgeId,
          edgeKind: e.edgeKind,
          sourceFilePath: e.sourceFilePath,
          sourceSymbolId: e.sourceSymbolId,
          targetFilePath: e.targetFilePath,
          targetSymbolId: e.targetSymbolId,
          externalPackage: e.externalPackage,
          rawName: e.rawName,
          resolutionStatus: e.resolutionStatus,
          resolutionReason: e.resolutionReason,
          startLine: e.startLine,
          startColumn: e.startColumn,
          endLine: e.endLine,
          endColumn: e.endColumn,
          semanticSource: e.semanticSource,
        })),
      });
    }

    for (let i = 0; i < options.diagnostics.length; i += PERSIST_CHUNK_SIZE) {
      const chunk = options.diagnostics.slice(i, i + PERSIST_CHUNK_SIZE);
      await tx.repositoryIndexDiagnostic.createMany({
        data: chunk.map((d) => ({
          indexId: options.indexId,
          generation: options.generation,
          filePath: d.filePath,
          severity: d.severity,
          code: d.code,
          message: d.message.slice(0, 1000),
          startLine: d.startLine,
          startColumn: d.startColumn,
          source: 'TS_COMPILER_API' as const,
        })),
      });
    }

    await tx.repositorySemanticProject.create({
      data: {
        indexId: options.indexId,
        generation: options.generation,
        projectKey: options.projectKey,
        configPath: options.configPath,
        semanticVersionHash: options.semanticVersionHash,
        inputDigest: options.inputDigest,
        outputDigest,
        status: options.status,
        failureReason: normalizedFailureReason,
        fileCount: options.fileCount,
        edgeCount: options.symbolEdges.length,
        diagnosticCount: options.diagnostics.length,
        durationMs: Math.max(0, options.durationMs),
      },
    });

    return {
      key: options.projectKey,
      status: options.status,
      failureReason: normalizedFailureReason,
    };
  });
}

function isNonTerminalCancellationOrFenceError(err: unknown): boolean {
  if (err instanceof SemanticFenceLostError) return true;
  if (err instanceof SemanticSubprocessError && err.code === 'SEMANTIC_CANCELLED') return true;
  if (err instanceof GitExecutionError && err.code === 'GIT_BLOB_READ_ABORTED') return true;
  return false;
}

export async function runSemanticEnrichmentPhase(
  options: RunSemanticPhaseOptions,
): Promise<RunSemanticPhaseResult> {
  const {
    prisma,
    logger,
    indexId,
    generationId,
    generation,
    claimToken,
    bareRepoPath,
    semanticVersionHash,
    limits,
    inventoryFiles,
    signal,
    checkControlState,
    readBlobs,
  } = options;
  const runSubprocess = options.runSubprocess ?? runSemanticSubprocess;
  const sleep = options.sleep ?? (async (ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxLocalRetries = options.maxLocalRetries ?? 1;
  const retryBackoffBaseMs = options.retryBackoffBaseMs ?? 50;
  const hasRemainingAttempts = options.hasRemainingAttempts ?? false;

  checkControlState();

  const { configFiles, failedConfigs } = await loadSemanticConfigFiles({
    inventoryFiles,
    bareRepoPath,
    limits,
    signal,
    readBlobs,
    checkControlState,
  });

  const plan = discoverSemanticProjects({
    inventoryFiles,
    configFiles,
  });

  const failedTsDirs = failedConfigs.filter((f) => f.isTsOrJsConfig).map((f) => f.dir);
  const adjustedProjects: PlannedSemanticProject[] = [];

  for (const project of plan.projects) {
    if (project.isFallback && failedTsDirs.length > 0) {
      const remainingFiles = project.sourceFiles.filter(
        (sf) => !failedTsDirs.some((dir) => isPathInsideDir(sf.path, dir)),
      );
      if (remainingFiles.length === 0) {
        continue;
      }
      adjustedProjects.push({ ...project, sourceFiles: remainingFiles });
      continue;
    }
    adjustedProjects.push(project);
  }

  const existingProjectKeys = new Set(adjustedProjects.map((p) => p.projectKey));
  for (const failedCfg of failedConfigs) {
    if (existingProjectKeys.has(failedCfg.path)) continue;
    existingProjectKeys.add(failedCfg.path);
    adjustedProjects.push({
      projectKey: failedCfg.path,
      configPath: failedCfg.path,
      projectDir: failedCfg.dir,
      isFallback: false,
      status: 'DEGRADED',
      failureReason: `${failedCfg.code}: ${failedCfg.message}`.slice(0, 500),
      sourceFiles: [],
      configFiles,
      extendsChain: [],
      projectReferences: [],
      moduleType: null,
      compilerOptions: {},
      diagnostics: [
        {
          filePath: failedCfg.path,
          severity: 'ERROR',
          code: failedCfg.code,
          message: failedCfg.message,
        },
      ],
    });
  }

  adjustedProjects.sort((a, b) =>
    a.projectKey < b.projectKey ? -1 : a.projectKey > b.projectKey ? 1 : 0,
  );

  if (adjustedProjects.length === 0) {
    return { projectUnits: [] };
  }

  const dbSymbols = await prisma.repositorySymbol.findMany({
    where: { indexId, generation },
    select: {
      symbolId: true,
      filePath: true,
      kind: true,
      name: true,
      startLine: true,
      startColumn: true,
      endLine: true,
      endColumn: true,
    },
    orderBy: { symbolId: 'asc' },
  });

  const structuralSymbols: SemanticStructuralSymbolRef[] = dbSymbols;
  const knownSymbolIds = new Set(dbSymbols.map((s) => s.symbolId));
  const symbolsByFile = new Map<string, SemanticStructuralSymbolRef[]>();
  for (const sym of structuralSymbols) {
    const list = symbolsByFile.get(sym.filePath) ?? [];
    list.push(sym);
    symbolsByFile.set(sym.filePath, list);
  }

  const projectUnits: SemanticStatusUnitResult[] = [];
  const unmatchedPlanDiagnostics = [...plan.diagnostics];

  for (let i = 0; i < adjustedProjects.length; i += 1) {
    const project = adjustedProjects[i]!;
    checkControlState();

    const matchedPlanDiags: SemanticConfigDiagnostic[] = [];
    for (let j = unmatchedPlanDiagnostics.length - 1; j >= 0; j -= 1) {
      const diag = unmatchedPlanDiagnostics[j]!;
      const diagDir = getPosixParentDir(diag.filePath);
      if (
        diag.filePath === project.projectKey ||
        isPathInsideDir(diag.filePath, project.projectDir) ||
        diagDir === project.projectDir
      ) {
        matchedPlanDiags.unshift(diag);
        unmatchedPlanDiagnostics.splice(j, 1);
      }
    }

    const extraPlanDiagnostics = [
      ...toSubprocessDiagnostics(project.diagnostics),
      ...toSubprocessDiagnostics(matchedPlanDiags),
      ...(i === adjustedProjects.length - 1
        ? toSubprocessDiagnostics(unmatchedPlanDiagnostics)
        : []),
    ];

    const resultUnit = await executeSingleSemanticProject({
      prisma,
      logger,
      indexId,
      generationId,
      generation,
      claimToken,
      bareRepoPath,
      semanticVersionHash,
      limits,
      project,
      symbolsByFile,
      knownSymbolIds,
      extraPlanDiagnostics,
      signal,
      checkControlState,
      readBlobs,
      runSubprocess,
      sleep,
      maxLocalRetries,
      retryBackoffBaseMs,
      hasRemainingAttempts,
    });

    projectUnits.push(resultUnit);
  }

  return { projectUnits };
}

async function executeSingleSemanticProject(options: {
  prisma: PrismaClient;
  logger: Logger;
  indexId: string;
  generationId: string;
  generation: number;
  claimToken: string;
  bareRepoPath: string;
  semanticVersionHash: string;
  limits: SemanticResourceLimits;
  project: PlannedSemanticProject;
  symbolsByFile: ReadonlyMap<string, readonly SemanticStructuralSymbolRef[]>;
  knownSymbolIds: ReadonlySet<string>;
  extraPlanDiagnostics: SemanticSubprocessDiagnostic[];
  signal: AbortSignal;
  checkControlState: () => void;
  readBlobs: ReadBlobsFn;
  runSubprocess: RunSemanticSubprocessFn;
  sleep: (ms: number) => Promise<void>;
  maxLocalRetries: number;
  retryBackoffBaseMs: number;
  hasRemainingAttempts: boolean;
}): Promise<SemanticStatusUnitResult> {
  const {
    prisma,
    logger,
    indexId,
    generationId,
    generation,
    claimToken,
    bareRepoPath,
    semanticVersionHash,
    limits,
    project,
    symbolsByFile,
    knownSymbolIds,
    extraPlanDiagnostics,
    signal,
    checkControlState,
    readBlobs,
    runSubprocess,
    sleep,
    maxLocalRetries,
    retryBackoffBaseMs,
    hasRemainingAttempts,
  } = options;

  // Handle planner-degraded or empty projects without spawning a subprocess
  if (project.status === 'DEGRADED' || project.sourceFiles.length === 0) {
    const inputDigest = computeSemanticProjectInputDigest({
      semanticVersionHash,
      limits,
      sourceFiles: project.sourceFiles,
      configFiles: project.configFiles,
    });
    const status: SemanticEnrichmentStatus = project.status === 'DEGRADED' ? 'DEGRADED' : 'SKIPPED';
    const failureReason =
      status === 'DEGRADED' ? (project.failureReason ?? 'SEMANTIC_PROJECT_PLAN_DEGRADED') : null;

    return persistProjectOutcomeAtomically({
      prisma,
      indexId,
      generationId,
      generation,
      claimToken,
      projectKey: project.projectKey,
      configPath: project.configPath,
      semanticVersionHash,
      inputDigest,
      status,
      failureReason,
      fileCount: project.sourceFiles.length,
      durationMs: 0,
      symbolEdges: [],
      diagnostics: extraPlanDiagnostics,
      knownSymbolIds,
    });
  }

  let snapshot;
  try {
    snapshot = await loadSemanticProjectSnapshot({
      project,
      bareRepoPath,
      semanticVersionHash,
      limits,
      signal,
      readBlobs,
    });
  } catch (err) {
    checkControlState();
    if (isNonTerminalCancellationOrFenceError(err)) {
      throw err;
    }
    if (err instanceof GitExecutionError && err.retryable) {
      throw err;
    }
    if (err instanceof SemanticSnapshotLimitError) {
      const inputDigest = computeSemanticProjectInputDigest({
        semanticVersionHash,
        limits,
        sourceFiles: project.sourceFiles,
        configFiles: project.configFiles,
      });
      const reason = `${err.code}: ${err.message}`;
      return persistProjectOutcomeAtomically({
        prisma,
        indexId,
        generationId,
        generation,
        claimToken,
        projectKey: project.projectKey,
        configPath: project.configPath,
        semanticVersionHash,
        inputDigest,
        status: 'DEGRADED',
        failureReason: reason,
        fileCount: project.sourceFiles.length,
        durationMs: 0,
        symbolEdges: [],
        diagnostics: [
          ...extraPlanDiagnostics,
          {
            filePath: project.configPath ?? project.projectKey,
            severity: 'ERROR',
            code: err.code,
            message: err.message.slice(0, 1000),
            startLine: null,
            startColumn: null,
          },
        ],
        knownSymbolIds,
      });
    }
    throw err;
  }

  // Exact ledger replay check before spawning Node.js compiler subprocess
  const existingLedger = await prisma.repositorySemanticProject.findUnique({
    where: {
      indexId_generation_projectKey: {
        indexId,
        generation,
        projectKey: project.projectKey,
      },
    },
  });
  if (existingLedger) {
    if (
      existingLedger.inputDigest === snapshot.inputDigest &&
      existingLedger.semanticVersionHash === semanticVersionHash
    ) {
      logger.info(
        {
          indexId,
          generation,
          projectKey: project.projectKey,
          inputDigest: snapshot.inputDigest,
        },
        'Exact semantic project replay detected; skipping subprocess execution',
      );
      return {
        key: existingLedger.projectKey,
        status: existingLedger.status,
        failureReason: existingLedger.failureReason,
      };
    }
    throw new SemanticOrchestrationError(
      'SEMANTIC_PROJECT_CONFLICT',
      `Conflicting semantic project digest for index=${indexId} gen=${generation} project=${project.projectKey}`,
      false,
    );
  }

  const projectStructuralSymbols: SemanticStructuralSymbolRef[] = [];
  for (const sf of snapshot.sourceFiles) {
    const syms = symbolsByFile.get(sf.path);
    if (syms) {
      projectStructuralSymbols.push(...syms);
    }
  }

  const request: SemanticSubprocessRequest = {
    projectKey: project.projectKey,
    configPath: project.configPath,
    expectedSemanticVersionHash: semanticVersionHash,
    compilerOptions: project.compilerOptions as Record<string, unknown>,
    sourceFiles: snapshot.sourceFiles.map((f) => ({
      path: f.path,
      objectSha: f.objectSha,
      language: f.language,
      content: f.content,
    })),
    configFiles: snapshot.configFiles,
    structuralSymbols: projectStructuralSymbols,
    limits,
  };

  let attempt = 0;
  let response: SemanticSubprocessResponse;

  while (true) {
    checkControlState();
    try {
      const rawResponse = await runSubprocess({
        request,
        signal,
      });
      response = SemanticSubprocessResponseSchema.parse(rawResponse);

      if (response.projectKey !== project.projectKey) {
        throw new SemanticSubprocessError(
          'SEMANTIC_INVALID_RESPONSE',
          `Subprocess returned projectKey '${response.projectKey}' expected '${project.projectKey}'`,
          false,
        );
      }
      if (response.versionInfo.semanticVersionHash !== semanticVersionHash) {
        throw new SemanticSubprocessError(
          'SEMANTIC_VERSION_MISMATCH',
          `Semantic version hash mismatch: expected ${semanticVersionHash}, got ${response.versionInfo.semanticVersionHash}`,
          false,
        );
      }
      break;
    } catch (err) {
      checkControlState();
      if (isNonTerminalCancellationOrFenceError(err)) {
        throw err;
      }

      if (err instanceof SemanticSubprocessError) {
        if (err.code === 'SEMANTIC_VERSION_MISMATCH') {
          throw err;
        }
        if (err.retryable && attempt < maxLocalRetries) {
          attempt += 1;
          await sleep(retryBackoffBaseMs * 2 ** (attempt - 1));
          continue;
        }
        // Retryable infrastructure failures must retry at BullMQ level if attempts remain
        if (err.retryable && hasRemainingAttempts) {
          throw err;
        }

        // Terminal project failure or final attempt: degrade project while preserving structural index
        const reason = `${err.code}: ${err.message}`;
        return persistProjectOutcomeAtomically({
          prisma,
          indexId,
          generationId,
          generation,
          claimToken,
          projectKey: project.projectKey,
          configPath: project.configPath,
          semanticVersionHash,
          inputDigest: snapshot.inputDigest,
          status: 'DEGRADED',
          failureReason: reason,
          fileCount: snapshot.sourceFiles.length,
          durationMs: 0,
          symbolEdges: [],
          diagnostics: [
            ...extraPlanDiagnostics,
            {
              filePath: project.configPath ?? project.projectKey,
              severity: 'ERROR',
              code: err.code,
              message: err.message.slice(0, 1000),
              startLine: null,
              startColumn: null,
            },
          ],
          knownSymbolIds,
        });
      }

      throw err;
    }
  }

  return persistProjectOutcomeAtomically({
    prisma,
    indexId,
    generationId,
    generation,
    claimToken,
    projectKey: project.projectKey,
    configPath: project.configPath,
    semanticVersionHash,
    inputDigest: snapshot.inputDigest,
    status: response.status,
    failureReason: response.failureReason,
    fileCount: snapshot.sourceFiles.length,
    durationMs: response.durationMs,
    symbolEdges: response.symbolEdges,
    diagnostics: [...extraPlanDiagnostics, ...response.diagnostics],
    knownSymbolIds,
  });
}
