import type { SymbolKind } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';

export type LocalizationPinErrorCode =
  | 'INVESTIGATION_NOT_FOUND'
  | 'INVESTIGATION_OWNERSHIP_MISMATCH'
  | 'SYMPTOM_OWNERSHIP_MISMATCH'
  | 'GENERATION_NOT_FOUND'
  | 'GENERATION_OWNERSHIP_MISMATCH'
  | 'GENERATION_NOT_AVAILABLE'
  | 'INVENTORY_NOT_COMPLETED';

export class LocalizationPinError extends Error {
  readonly code: LocalizationPinErrorCode;

  constructor(code: LocalizationPinErrorCode, message: string) {
    super(message);
    this.name = 'LocalizationPinError';
    this.code = code;
  }
}

export class LocalizationCancelledError extends Error {
  constructor(message = 'Localization cancelled') {
    super(message);
    this.name = 'LocalizationCancelledError';
  }
}

export interface LocalizationOwnershipInput {
  investigationId: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  symptoms: readonly { id: string; ordinal: number; description: string }[];
}

export interface PinnedLocalizationScope {
  investigationId: string;
  indexId: string;
  generationId: string;
  generation: number;
  inventoryId: string;
  inventoryGeneration: number;
}

export interface IndexedFileRecord {
  path: string;
  language: string | null;
}

export interface IndexedSymbolRecord {
  symbolId: string;
  filePath: string;
  name: string;
  fullyQualifiedName: string | null;
  kind: SymbolKind;
  isExported: boolean;
  parentSymbolId: string | null;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface AncestorSymbolRecord {
  symbolId: string;
  name: string;
  parentSymbolId: string | null;
}

export interface KeysetPageResult<T, C> {
  items: T[];
  hasMore: boolean;
  nextCursor: C | null;
}

export interface FileLineSymbolCursor {
  startLine: number;
  symbolId: string;
}

export interface SymbolNameCursor {
  filePath: string;
  startLine: number;
  symbolId: string;
}

export interface LocalizationLookupPort {
  verifyOwnershipAndScope(
    input: LocalizationOwnershipInput,
    signal?: AbortSignal,
  ): Promise<PinnedLocalizationScope>;

  findExactFile(
    scope: PinnedLocalizationScope,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<IndexedFileRecord | null>;

  findSuffixFilesPage(
    scope: PinnedLocalizationScope,
    input: { suffix: string; limit: number; cursorPath: string | null },
    signal?: AbortSignal,
  ): Promise<KeysetPageResult<IndexedFileRecord, string>>;

  findSymbolsInFileLinesPage(
    scope: PinnedLocalizationScope,
    input: {
      filePath: string;
      minLine: number;
      maxLine: number;
      limit: number;
      cursor: FileLineSymbolCursor | null;
    },
    signal?: AbortSignal,
  ): Promise<KeysetPageResult<IndexedSymbolRecord, FileLineSymbolCursor>>;

  findSymbolsByNamePage(
    scope: PinnedLocalizationScope,
    input: { name: string; limit: number; cursor: SymbolNameCursor | null },
    signal?: AbortSignal,
  ): Promise<KeysetPageResult<IndexedSymbolRecord, SymbolNameCursor>>;

  findAncestorSymbolsByIds(
    scope: PinnedLocalizationScope,
    symbolIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<AncestorSymbolRecord[]>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LocalizationCancelledError();
  }
}

/**
 * Read-only Prisma lookup adapter enforcing strict investigation/symptom/generation/inventory
 * ownership, `included = true` inventory eligibility across all lookup paths, and
 * keyset-paginated retrieval with non-counted +1 probe detection.
 */
export function createPrismaLocalizationLookup(prisma: PrismaClient): LocalizationLookupPort {
  return {
    async verifyOwnershipAndScope(input, signal) {
      throwIfAborted(signal);
      const investigation = await prisma.investigation.findUnique({
        where: { id: input.investigationId },
        select: {
          id: true,
          repositoryId: true,
          revisionId: true,
          indexId: true,
          generationId: true,
          generation: true,
          symptoms: { select: { id: true } },
        },
      });
      if (!investigation) {
        throw new LocalizationPinError(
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
        throw new LocalizationPinError(
          'INVESTIGATION_OWNERSHIP_MISMATCH',
          `Investigation ${input.investigationId} does not match the requested repository, revision, index, or generation`,
        );
      }

      const ownedSymptomIds = new Set(investigation.symptoms.map((s) => s.id));
      for (const symptom of input.symptoms) {
        if (!ownedSymptomIds.has(symptom.id)) {
          throw new LocalizationPinError(
            'SYMPTOM_OWNERSHIP_MISMATCH',
            `Symptom ${symptom.id} does not belong to Investigation ${input.investigationId}`,
          );
        }
      }

      throwIfAborted(signal);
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
        },
      });
      if (!generationRecord) {
        throw new LocalizationPinError(
          'GENERATION_NOT_FOUND',
          `RepositoryIndexGeneration ${investigation.generationId} was not found`,
        );
      }

      if (
        generationRecord.indexId !== investigation.indexId ||
        generationRecord.revisionId !== investigation.revisionId ||
        generationRecord.generation !== investigation.generation
      ) {
        throw new LocalizationPinError(
          'GENERATION_OWNERSHIP_MISMATCH',
          `RepositoryIndexGeneration ${generationRecord.id} does not match investigation index/revision/generation`,
        );
      }

      if (
        generationRecord.status !== 'COMPLETED' ||
        generationRecord.retentionStatus !== 'RETAINED'
      ) {
        throw new LocalizationPinError(
          'GENERATION_NOT_AVAILABLE',
          `RepositoryIndexGeneration ${generationRecord.id} is not COMPLETED and RETAINED`,
        );
      }

      throwIfAborted(signal);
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
        throw new LocalizationPinError(
          'INVENTORY_NOT_COMPLETED',
          `RepositoryInventory ${generationRecord.inventoryId} is missing, mismatched, or not COMPLETED`,
        );
      }

      return {
        investigationId: investigation.id,
        indexId: investigation.indexId,
        generationId: investigation.generationId,
        generation: investigation.generation,
        inventoryId: inventory.id,
        inventoryGeneration: inventory.generation,
      };
    },

    async findExactFile(scope, filePath, signal) {
      throwIfAborted(signal);
      const row = await prisma.repositoryInventoryFile.findFirst({
        where: {
          inventoryId: scope.inventoryId,
          generation: scope.inventoryGeneration,
          included: true,
          path: filePath,
        },
        select: { path: true, language: true },
      });
      return row ?? null;
    },

    async findSuffixFilesPage(scope, { suffix, limit, cursorPath }, signal) {
      throwIfAborted(signal);
      if (limit <= 0) {
        return { items: [], hasMore: true, nextCursor: cursorPath };
      }
      const rows = await prisma.repositoryInventoryFile.findMany({
        where: {
          inventoryId: scope.inventoryId,
          generation: scope.inventoryGeneration,
          included: true,
          path: {
            endsWith: `/${suffix}`,
            ...(cursorPath !== null ? { gt: cursorPath } : {}),
          },
        },
        orderBy: { path: 'asc' },
        take: limit + 1,
        select: { path: true, language: true },
      });

      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const lastItem = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: lastItem ? lastItem.path : cursorPath,
      };
    },

    async findSymbolsInFileLinesPage(scope, { filePath, minLine, maxLine, limit, cursor }, signal) {
      throwIfAborted(signal);
      if (limit <= 0) {
        return { items: [], hasMore: true, nextCursor: cursor };
      }

      const eligibleFile = await prisma.repositoryInventoryFile.findFirst({
        where: {
          inventoryId: scope.inventoryId,
          generation: scope.inventoryGeneration,
          included: true,
          path: filePath,
        },
        select: { path: true },
      });
      if (!eligibleFile) {
        return { items: [], hasMore: false, nextCursor: cursor };
      }

      throwIfAborted(signal);
      const rows = await prisma.repositorySymbol.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          filePath,
          startLine: { lte: maxLine },
          endLine: { gte: minLine },
          ...(cursor !== null
            ? {
                OR: [
                  { startLine: { gt: cursor.startLine } },
                  { startLine: cursor.startLine, symbolId: { gt: cursor.symbolId } },
                ],
              }
            : {}),
        },
        orderBy: [{ startLine: 'asc' }, { symbolId: 'asc' }],
        take: limit + 1,
        select: {
          symbolId: true,
          filePath: true,
          name: true,
          fullyQualifiedName: true,
          kind: true,
          isExported: true,
          parentSymbolId: true,
          startLine: true,
          startColumn: true,
          endLine: true,
          endColumn: true,
        },
      });

      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      const lastItem = items[items.length - 1];
      return {
        items,
        hasMore,
        nextCursor: lastItem
          ? { startLine: lastItem.startLine, symbolId: lastItem.symbolId }
          : cursor,
      };
    },

    async findSymbolsByNamePage(scope, { name, limit, cursor }, signal) {
      throwIfAborted(signal);
      if (limit <= 0) {
        return { items: [], hasMore: true, nextCursor: cursor };
      }

      const rows = await prisma.repositorySymbol.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          name,
          ...(cursor !== null
            ? {
                OR: [
                  { filePath: { gt: cursor.filePath } },
                  {
                    filePath: cursor.filePath,
                    startLine: { gt: cursor.startLine },
                  },
                  {
                    filePath: cursor.filePath,
                    startLine: cursor.startLine,
                    symbolId: { gt: cursor.symbolId },
                  },
                ],
              }
            : {}),
        },
        orderBy: [{ filePath: 'asc' }, { startLine: 'asc' }, { symbolId: 'asc' }],
        take: limit + 1,
        select: {
          symbolId: true,
          filePath: true,
          name: true,
          fullyQualifiedName: true,
          kind: true,
          isExported: true,
          parentSymbolId: true,
          startLine: true,
          startColumn: true,
          endLine: true,
          endColumn: true,
        },
      });

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const lastRaw = pageRows[pageRows.length - 1];
      const nextCursor = lastRaw
        ? { filePath: lastRaw.filePath, startLine: lastRaw.startLine, symbolId: lastRaw.symbolId }
        : cursor;

      if (pageRows.length === 0) {
        return { items: [], hasMore, nextCursor };
      }

      // Enforce inventory eligibility: never return symbols from excluded/non-inventory files.
      throwIfAborted(signal);
      const uniquePaths = [...new Set(pageRows.map((r) => r.filePath))];
      const eligibleFiles = await prisma.repositoryInventoryFile.findMany({
        where: {
          inventoryId: scope.inventoryId,
          generation: scope.inventoryGeneration,
          included: true,
          path: { in: uniquePaths },
        },
        select: { path: true },
      });
      const eligibleSet = new Set(eligibleFiles.map((f) => f.path));

      return {
        items: pageRows.filter((r) => eligibleSet.has(r.filePath)),
        hasMore,
        nextCursor,
      };
    },

    async findAncestorSymbolsByIds(scope, symbolIds, signal) {
      throwIfAborted(signal);
      if (symbolIds.length === 0) {
        return [];
      }
      return prisma.repositorySymbol.findMany({
        where: {
          indexId: scope.indexId,
          generation: scope.generation,
          symbolId: { in: [...symbolIds] },
        },
        orderBy: { symbolId: 'asc' },
        select: {
          symbolId: true,
          name: true,
          parentSymbolId: true,
        },
      });
    },
  };
}
