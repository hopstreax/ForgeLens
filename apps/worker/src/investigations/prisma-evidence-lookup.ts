import type {
  ModuleEdgeKind,
  ModuleResolutionStatus,
  ParseDiagnosticSeverity,
  ParseDiagnosticSource,
  SemanticResolutionStatus,
  SupportedSourceLanguage,
  SymbolEdgeKind,
  SymbolKind,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { EvidenceBudgetTracker } from './evidence-budgets.js';

type RepositorySymbolEdgeWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositorySymbolEdge']['findMany']>[0]>['where']
>;
type RepositoryModuleEdgeWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositoryModuleEdge']['findMany']>[0]>['where']
>;
type RepositoryIndexDiagnosticWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['repositoryIndexDiagnostic']['findMany']>[0]>['where']
>;
type IndexFileOutcomeStatus = Awaited<
  ReturnType<PrismaClient['repositoryIndexFileOutcome']['findMany']>
>[number]['status'];

export type EvidencePinErrorCode =
  | 'INVESTIGATION_NOT_FOUND'
  | 'INVESTIGATION_OWNERSHIP_MISMATCH'
  | 'INVESTIGATION_NOT_RUNNING'
  | 'SYMPTOM_OWNERSHIP_MISMATCH'
  | 'LOCALIZATION_OWNERSHIP_MISMATCH'
  | 'GENERATION_NOT_FOUND'
  | 'GENERATION_OWNERSHIP_MISMATCH'
  | 'GENERATION_NOT_AVAILABLE'
  | 'INVENTORY_NOT_COMPLETED';

export class EvidencePinError extends Error {
  readonly code: EvidencePinErrorCode;

  constructor(code: EvidencePinErrorCode, message: string) {
    super(message);
    this.name = 'EvidencePinError';
    this.code = code;
  }
}

export type EvidenceIntegrityErrorCode =
  'MISSING_CANONICAL_SYMBOL' | 'EXCLUDED_CANONICAL_FILE' | 'MISSING_CANONICAL_EDGE';

export class EvidenceIntegrityError extends Error {
  readonly code: EvidenceIntegrityErrorCode;

  constructor(code: EvidenceIntegrityErrorCode, message: string) {
    super(message);
    this.name = 'EvidenceIntegrityError';
    this.code = code;
  }
}

export class EvidenceCancelledError extends Error {
  constructor(message = 'Evidence construction cancelled') {
    super(message);
    this.name = 'EvidenceCancelledError';
  }
}

export interface EvidenceOwnershipInput {
  investigationId: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  claimToken?: string;
  symptomIds: readonly string[];
  localizationIds: readonly string[];
}

export interface PinnedEvidenceScope {
  investigationId: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  inventoryId: string;
  inventoryGeneration: number;
  analyzerVersion: string;
  effectiveVersionHash: string | null;
}

export interface EvidenceSymbolRecord {
  symbolId: string;
  filePath: string;
  name: string;
  fullyQualifiedName: string | null;
  kind: SymbolKind;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface EvidenceSymbolEdgeRecord {
  edgeId: string;
  edgeKind: SymbolEdgeKind;
  sourceFilePath: string;
  sourceSymbolId: string | null;
  targetFilePath: string | null;
  targetSymbolId: string | null;
  externalPackage: string | null;
  rawName: string;
  resolutionStatus: SemanticResolutionStatus;
  resolutionReason: string | null;
  startLine: number;
  startColumn: number;
}

export interface EvidenceModuleEdgeRecord {
  id: string;
  edgeKind: ModuleEdgeKind;
  sourcePath: string;
  rawSpecifier: string | null;
  resolutionStatus: ModuleResolutionStatus;
  resolvedTargetPath: string | null;
  startLine: number;
  startColumn: number;
}

export interface EvidenceDiagnosticRecord {
  id: string;
  filePath: string;
  severity: ParseDiagnosticSeverity;
  code: string;
  message: string;
  startLine: number | null;
  startColumn: number | null;
  source: ParseDiagnosticSource;
}

export interface EvidenceFileOutcomeRecord {
  id: string;
  path: string;
  language: SupportedSourceLanguage | null;
  status: IndexFileOutcomeStatus;
  symbolCount: number;
  edgeCount: number;
  diagnosticCount: number;
  errorCode: string | null;
}

export interface KeysetPage<T, C> {
  items: T[];
  hasMore: boolean;
  nextCursor: C | null;
}

export interface SymbolEdgeCursor {
  sourceFilePath: string;
  startLine: number;
  startColumn: number;
  edgeId: string;
}

export interface ModuleEdgeCursor {
  sourcePath: string;
  startLine: number;
  startColumn: number;
  id: string;
}

export interface DiagnosticCursor {
  severity: ParseDiagnosticSeverity;
  startLine: number | null;
  startColumn: number | null;
  id: string;
}

export interface EvidenceLookupPort {
  verifyOwnershipAndScope(
    input: EvidenceOwnershipInput,
    tracker?: EvidenceBudgetTracker,
    signal?: AbortSignal,
  ): Promise<PinnedEvidenceScope>;

  findIncludedFilesByPaths(
    scope: PinnedEvidenceScope,
    filePaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<string[]>;

  findSymbolsByIds(
    scope: PinnedEvidenceScope,
    symbolIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<EvidenceSymbolRecord[]>;

  findSymbolEdgesPage(
    scope: PinnedEvidenceScope,
    input: {
      direction: 'OUTGOING' | 'INCOMING';
      symbolId: string;
      allowedEdgeKinds: readonly SymbolEdgeKind[];
      limit: number;
      cursor: SymbolEdgeCursor | null;
    },
    signal?: AbortSignal,
  ): Promise<KeysetPage<EvidenceSymbolEdgeRecord, SymbolEdgeCursor>>;

  findModuleEdgesPage(
    scope: PinnedEvidenceScope,
    input: {
      direction: 'OUTGOING' | 'INCOMING';
      filePath: string;
      limit: number;
      cursor: ModuleEdgeCursor | null;
    },
    signal?: AbortSignal,
  ): Promise<KeysetPage<EvidenceModuleEdgeRecord, ModuleEdgeCursor>>;

  findDiagnosticsPage(
    scope: PinnedEvidenceScope,
    input: {
      filePath: string;
      limit: number;
      cursor: DiagnosticCursor | null;
    },
    signal?: AbortSignal,
  ): Promise<KeysetPage<EvidenceDiagnosticRecord, DiagnosticCursor>>;

  findFileOutcomesByPaths(
    scope: PinnedEvidenceScope,
    filePaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<EvidenceFileOutcomeRecord[]>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new EvidenceCancelledError();
  }
}

function buildDiagnosticCursorWhere(cursor: DiagnosticCursor): RepositoryIndexDiagnosticWhereInput {
  const sameSeverityDifferentPos: RepositoryIndexDiagnosticWhereInput[] = [];
  if (cursor.startLine !== null) {
    sameSeverityDifferentPos.push({ startLine: { gt: cursor.startLine } }, { startLine: null });
    if (cursor.startColumn !== null) {
      sameSeverityDifferentPos.push(
        { startLine: cursor.startLine, startColumn: { gt: cursor.startColumn } },
        { startLine: cursor.startLine, startColumn: null },
        { startLine: cursor.startLine, startColumn: cursor.startColumn, id: { gt: cursor.id } },
      );
    } else {
      sameSeverityDifferentPos.push({
        startLine: cursor.startLine,
        startColumn: null,
        id: { gt: cursor.id },
      });
    }
  } else if (cursor.startColumn !== null) {
    sameSeverityDifferentPos.push(
      { startLine: null, startColumn: { gt: cursor.startColumn } },
      { startLine: null, startColumn: null },
      { startLine: null, startColumn: cursor.startColumn, id: { gt: cursor.id } },
    );
  } else {
    sameSeverityDifferentPos.push({
      startLine: null,
      startColumn: null,
      id: { gt: cursor.id },
    });
  }

  const greaterSeverities: ParseDiagnosticSeverity[] =
    cursor.severity === 'ERROR'
      ? ['WARNING', 'INFO']
      : cursor.severity === 'WARNING'
        ? ['INFO']
        : [];

  return {
    OR: [
      ...(greaterSeverities.length > 0 ? [{ severity: { in: greaterSeverities } }] : []),
      {
        severity: cursor.severity,
        OR: sameSeverityDifferentPos,
      },
    ],
  };
}

/**
 * Bounded, generation-scoped Prisma lookup adapter for Stage 3.1C-2 evidence construction.
 */
export function createPrismaEvidenceLookup(prisma: PrismaClient): EvidenceLookupPort {
  return {
    async verifyOwnershipAndScope(input, tracker, signal) {
      throwIfAborted(signal);
      tracker?.recordOwnershipQuery();
      const investigation = await prisma.investigation.findUnique({
        where: { id: input.investigationId },
        select: {
          id: true,
          repositoryId: true,
          revisionId: true,
          indexId: true,
          generationId: true,
          generation: true,
          status: true,
          claimToken: true,
          symptoms: { select: { id: true } },
          localizations: { select: { id: true } },
        },
      });
      if (!investigation) {
        throw new EvidencePinError(
          'INVESTIGATION_NOT_FOUND',
          `Investigation ${input.investigationId} was not found`,
        );
      }

      if (
        investigation.repositoryId !== input.repositoryId ||
        investigation.revisionId !== input.revisionId ||
        investigation.indexId !== input.indexId ||
        investigation.generationId !== input.generationId ||
        investigation.generation !== input.generation
      ) {
        throw new EvidencePinError(
          'INVESTIGATION_OWNERSHIP_MISMATCH',
          `Investigation ${input.investigationId} does not match requested ownership/generation`,
        );
      }

      if (
        investigation.status !== 'RUNNING' ||
        (input.claimToken !== undefined && investigation.claimToken !== input.claimToken)
      ) {
        throw new EvidencePinError(
          'INVESTIGATION_NOT_RUNNING',
          `Investigation ${input.investigationId} is not RUNNING with the expected claim token`,
        );
      }

      const ownedSymptoms = new Set(investigation.symptoms.map((s) => s.id));
      for (const symptomId of input.symptomIds) {
        if (!ownedSymptoms.has(symptomId)) {
          throw new EvidencePinError(
            'SYMPTOM_OWNERSHIP_MISMATCH',
            `Symptom ${symptomId} does not belong to Investigation ${input.investigationId}`,
          );
        }
      }

      const ownedLocalizations = new Set(investigation.localizations.map((l) => l.id));
      for (const locId of input.localizationIds) {
        if (!ownedLocalizations.has(locId)) {
          throw new EvidencePinError(
            'LOCALIZATION_OWNERSHIP_MISMATCH',
            `Localization ${locId} does not belong to Investigation ${input.investigationId}`,
          );
        }
      }

      throwIfAborted(signal);
      tracker?.recordOwnershipQuery();
      const generationRecord = await prisma.repositoryIndexGeneration.findUnique({
        where: { id: investigation.generationId },
        select: {
          id: true,
          indexId: true,
          revisionId: true,
          generation: true,
          inventoryId: true,
          status: true,
          retentionStatus: true,
          effectiveVersionHash: true,
          index: { select: { analyzerVersion: true } },
        },
      });
      if (!generationRecord) {
        throw new EvidencePinError(
          'GENERATION_NOT_FOUND',
          `RepositoryIndexGeneration ${investigation.generationId} was not found`,
        );
      }

      if (
        generationRecord.indexId !== investigation.indexId ||
        generationRecord.revisionId !== investigation.revisionId ||
        generationRecord.generation !== investigation.generation
      ) {
        throw new EvidencePinError(
          'GENERATION_OWNERSHIP_MISMATCH',
          `RepositoryIndexGeneration ${generationRecord.id} does not match investigation`,
        );
      }

      if (
        generationRecord.status !== 'COMPLETED' ||
        generationRecord.retentionStatus !== 'RETAINED'
      ) {
        throw new EvidencePinError(
          'GENERATION_NOT_AVAILABLE',
          `RepositoryIndexGeneration ${generationRecord.id} is not COMPLETED and RETAINED`,
        );
      }

      throwIfAborted(signal);
      tracker?.recordOwnershipQuery();
      const inventory = await prisma.repositoryInventory.findUnique({
        where: { id: generationRecord.inventoryId },
        select: {
          id: true,
          revisionId: true,
          generation: true,
          status: true,
        },
      });
      if (
        !inventory ||
        inventory.revisionId !== investigation.revisionId ||
        inventory.status !== 'COMPLETED'
      ) {
        throw new EvidencePinError(
          'INVENTORY_NOT_COMPLETED',
          `RepositoryInventory ${generationRecord.inventoryId} is missing, mismatched, or not COMPLETED`,
        );
      }

      return {
        investigationId: investigation.id,
        repositoryId: investigation.repositoryId,
        revisionId: investigation.revisionId,
        indexId: investigation.indexId,
        generationId: investigation.generationId,
        generation: investigation.generation,
        inventoryId: inventory.id,
        inventoryGeneration: inventory.generation,
        analyzerVersion: generationRecord.index.analyzerVersion,
        effectiveVersionHash: generationRecord.effectiveVersionHash,
      };
    },

    async findIncludedFilesByPaths(scope, filePaths, signal) {
      throwIfAborted(signal);
      if (filePaths.length === 0) return [];
      const rows = await prisma.repositoryInventoryFile.findMany({
        where: {
          inventoryId: scope.inventoryId,
          generation: scope.inventoryGeneration,
          included: true,
          path: { in: [...filePaths] },
        },
        orderBy: { path: 'asc' },
        select: { path: true },
      });
      return rows.map((r) => r.path);
    },

    async findSymbolsByIds(scope, symbolIds, signal) {
      throwIfAborted(signal);
      if (symbolIds.length === 0) return [];
      return prisma.repositorySymbol.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          symbolId: { in: [...symbolIds] },
        },
        orderBy: { symbolId: 'asc' },
        select: {
          symbolId: true,
          filePath: true,
          name: true,
          fullyQualifiedName: true,
          kind: true,
          startLine: true,
          startColumn: true,
          endLine: true,
          endColumn: true,
        },
      });
    },

    async findSymbolEdgesPage(scope, input, signal) {
      throwIfAborted(signal);
      if (input.limit <= 0 || input.allowedEdgeKinds.length === 0) {
        return { items: [], hasMore: false, nextCursor: input.cursor };
      }

      const cursorWhere: RepositorySymbolEdgeWhereInput = input.cursor
        ? {
            OR: [
              { sourceFilePath: { gt: input.cursor.sourceFilePath } },
              {
                sourceFilePath: input.cursor.sourceFilePath,
                startLine: { gt: input.cursor.startLine },
              },
              {
                sourceFilePath: input.cursor.sourceFilePath,
                startLine: input.cursor.startLine,
                startColumn: { gt: input.cursor.startColumn },
              },
              {
                sourceFilePath: input.cursor.sourceFilePath,
                startLine: input.cursor.startLine,
                startColumn: input.cursor.startColumn,
                edgeId: { gt: input.cursor.edgeId },
              },
            ],
          }
        : {};

      const rows = await prisma.repositorySymbolEdge.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          edgeKind: { in: [...input.allowedEdgeKinds] },
          ...(input.direction === 'OUTGOING'
            ? { sourceSymbolId: input.symbolId }
            : { targetSymbolId: input.symbolId }),
          ...cursorWhere,
        },
        orderBy: [
          { sourceFilePath: 'asc' },
          { startLine: 'asc' },
          { startColumn: 'asc' },
          { edgeId: 'asc' },
        ],
        take: input.limit + 1,
        select: {
          edgeId: true,
          edgeKind: true,
          sourceFilePath: true,
          sourceSymbolId: true,
          targetFilePath: true,
          targetSymbolId: true,
          externalPackage: true,
          rawName: true,
          resolutionStatus: true,
          resolutionReason: true,
          startLine: true,
          startColumn: true,
        },
      });

      const hasMore = rows.length > input.limit;
      const items = hasMore ? rows.slice(0, input.limit) : rows;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? {
              sourceFilePath: last.sourceFilePath,
              startLine: last.startLine,
              startColumn: last.startColumn,
              edgeId: last.edgeId,
            }
          : input.cursor,
      };
    },

    async findModuleEdgesPage(scope, input, signal) {
      throwIfAborted(signal);
      if (input.limit <= 0) {
        return { items: [], hasMore: false, nextCursor: input.cursor };
      }

      const cursorWhere: RepositoryModuleEdgeWhereInput = input.cursor
        ? {
            OR: [
              { sourcePath: { gt: input.cursor.sourcePath } },
              {
                sourcePath: input.cursor.sourcePath,
                startLine: { gt: input.cursor.startLine },
              },
              {
                sourcePath: input.cursor.sourcePath,
                startLine: input.cursor.startLine,
                startColumn: { gt: input.cursor.startColumn },
              },
              {
                sourcePath: input.cursor.sourcePath,
                startLine: input.cursor.startLine,
                startColumn: input.cursor.startColumn,
                id: { gt: input.cursor.id },
              },
            ],
          }
        : {};

      const rows = await prisma.repositoryModuleEdge.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          ...(input.direction === 'OUTGOING'
            ? { sourcePath: input.filePath }
            : { resolvedTargetPath: input.filePath }),
          ...cursorWhere,
        },
        orderBy: [
          { sourcePath: 'asc' },
          { startLine: 'asc' },
          { startColumn: 'asc' },
          { id: 'asc' },
        ],
        take: input.limit + 1,
        select: {
          id: true,
          edgeKind: true,
          sourcePath: true,
          rawSpecifier: true,
          resolutionStatus: true,
          resolvedTargetPath: true,
          startLine: true,
          startColumn: true,
        },
      });

      const hasMore = rows.length > input.limit;
      const items = hasMore ? rows.slice(0, input.limit) : rows;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? {
              sourcePath: last.sourcePath,
              startLine: last.startLine,
              startColumn: last.startColumn,
              id: last.id,
            }
          : input.cursor,
      };
    },

    async findDiagnosticsPage(scope, input, signal) {
      throwIfAborted(signal);
      if (input.limit <= 0) {
        return { items: [], hasMore: false, nextCursor: input.cursor };
      }

      const cursorWhere = input.cursor ? buildDiagnosticCursorWhere(input.cursor) : {};
      const rows = await prisma.repositoryIndexDiagnostic.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          filePath: input.filePath,
          ...cursorWhere,
        },
        orderBy: [{ severity: 'asc' }, { startLine: 'asc' }, { startColumn: 'asc' }, { id: 'asc' }],
        take: input.limit + 1,
        select: {
          id: true,
          filePath: true,
          severity: true,
          code: true,
          message: true,
          startLine: true,
          startColumn: true,
          source: true,
        },
      });

      const hasMore = rows.length > input.limit;
      const items = hasMore ? rows.slice(0, input.limit) : rows;
      const last = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: last
          ? {
              severity: last.severity,
              startLine: last.startLine,
              startColumn: last.startColumn,
              id: last.id,
            }
          : input.cursor,
      };
    },

    async findFileOutcomesByPaths(scope, filePaths, signal) {
      throwIfAborted(signal);
      if (filePaths.length === 0) return [];
      return prisma.repositoryIndexFileOutcome.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          path: { in: [...filePaths] },
        },
        orderBy: { path: 'asc' },
        select: {
          id: true,
          path: true,
          language: true,
          status: true,
          symbolCount: true,
          edgeCount: true,
          diagnosticCount: true,
          errorCode: true,
        },
      });
    },
  };
}
