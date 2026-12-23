import type {
  GitObjectType,
  InventoryFileCategory,
  InvestigationEvidenceStatus,
  ParseDiagnosticSeverity,
  ParseDiagnosticSource,
  RepositoryFactStatus,
  SymptomAttributionCertainty,
  SymbolKind,
  EvidenceDirection,
  EvidenceItemKind,
  EvidenceProvenanceRole,
  EvidenceRelationType,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type {
  SelectableEvidenceEdge,
  SelectableEvidenceItem,
  SelectableEvidenceProvenance,
  SelectHypothesisEvidenceInput,
} from './evidence-selector.js';

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const SHA1_HEX_REGEX = /^[0-9a-f]{40}$/;

const MAX_SYMPTOMS = 100;
const MAX_EVIDENCE_ITEMS = 500;
const MAX_EVIDENCE_EDGES = 1_000;
const MAX_EVIDENCE_PROVENANCE = 5_000;

type IndexFileOutcomeStatus = Awaited<
  ReturnType<PrismaClient['repositoryIndexFileOutcome']['findMany']>
>[number]['status'];

export type HypothesisContextPinErrorCode =
  | 'INVESTIGATION_NOT_FOUND'
  | 'INVESTIGATION_OWNERSHIP_MISMATCH'
  | 'INVESTIGATION_NOT_COMPLETED'
  | 'EVIDENCE_DIGEST_MISSING'
  | 'EVIDENCE_DIGEST_MISMATCH'
  | 'GENERATION_NOT_FOUND'
  | 'GENERATION_OWNERSHIP_MISMATCH'
  | 'GENERATION_NOT_AVAILABLE'
  | 'INVENTORY_NOT_AVAILABLE'
  | 'REVISION_NOT_FOUND'
  | 'REVISION_COMMIT_MISMATCH'
  | 'SNAPSHOT_NOT_AVAILABLE'
  | 'CROSS_GENERATION_EVIDENCE_REFERENCE'
  | 'SYMPTOMS_OVERFLOW'
  | 'EVIDENCE_ITEMS_OVERFLOW'
  | 'EVIDENCE_EDGES_OVERFLOW'
  | 'EVIDENCE_PROVENANCE_OVERFLOW';

export class HypothesisContextPinError extends Error {
  readonly code: HypothesisContextPinErrorCode;

  constructor(code: HypothesisContextPinErrorCode, message: string) {
    super(message);
    this.name = 'HypothesisContextPinError';
    this.code = code;
  }
}

export class HypothesisContextCancelledError extends Error {
  constructor(message = 'Hypothesis context loading cancelled') {
    super(message);
    this.name = 'HypothesisContextCancelledError';
  }
}

export type HypothesisContextConfigErrorCode =
  'INVALID_TX_MAX_WAIT' | 'INVALID_TX_TIMEOUT' | 'INVALID_TX_LOCK_TIMEOUT';

export class HypothesisContextConfigError extends Error {
  readonly code: HypothesisContextConfigErrorCode;

  constructor(code: HypothesisContextConfigErrorCode, message: string) {
    super(message);
    this.name = 'HypothesisContextConfigError';
    this.code = code;
  }
}

const DEFAULT_HYPOTHESIS_TX_OPTIONS = {
  maxWaitMs: 5_000,
  timeoutMs: 15_000,
  lockTimeoutMs: 5_000,
} as const;

const MAX_HYPOTHESIS_TX_MAX_WAIT_MS = 30_000;
const MAX_HYPOTHESIS_TX_TIMEOUT_MS = 60_000;
const MAX_HYPOTHESIS_TX_LOCK_TIMEOUT_MS = 60_000;

function validateHypothesisTxOptions(txOptions?: LoadHypothesisContextInput['txOptions']): {
  maxWaitMs: number;
  timeoutMs: number;
  lockTimeoutMs: number;
} {
  const maxWaitMs = txOptions?.maxWaitMs ?? DEFAULT_HYPOTHESIS_TX_OPTIONS.maxWaitMs;
  const timeoutMs = txOptions?.timeoutMs ?? DEFAULT_HYPOTHESIS_TX_OPTIONS.timeoutMs;
  const lockTimeoutMs = txOptions?.lockTimeoutMs ?? DEFAULT_HYPOTHESIS_TX_OPTIONS.lockTimeoutMs;

  if (!Number.isInteger(maxWaitMs) || maxWaitMs < 1 || maxWaitMs > MAX_HYPOTHESIS_TX_MAX_WAIT_MS) {
    throw new HypothesisContextConfigError(
      'INVALID_TX_MAX_WAIT',
      `txOptions.maxWaitMs must be a positive integer <= ${MAX_HYPOTHESIS_TX_MAX_WAIT_MS}`,
    );
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_HYPOTHESIS_TX_TIMEOUT_MS) {
    throw new HypothesisContextConfigError(
      'INVALID_TX_TIMEOUT',
      `txOptions.timeoutMs must be a positive integer <= ${MAX_HYPOTHESIS_TX_TIMEOUT_MS}`,
    );
  }
  if (
    !Number.isInteger(lockTimeoutMs) ||
    lockTimeoutMs < 1 ||
    lockTimeoutMs > MAX_HYPOTHESIS_TX_LOCK_TIMEOUT_MS ||
    lockTimeoutMs > timeoutMs
  ) {
    throw new HypothesisContextConfigError(
      'INVALID_TX_LOCK_TIMEOUT',
      `txOptions.lockTimeoutMs must be a positive integer <= ${MAX_HYPOTHESIS_TX_LOCK_TIMEOUT_MS} and <= timeoutMs`,
    );
  }

  return { maxWaitMs, timeoutMs, lockTimeoutMs };
}

export interface LoadHypothesisContextInput {
  investigationId: string;
  repositoryId: string;
  expectedEvidenceBuildDigest?: string;
  expectedCommitSha?: string;
  txOptions?: {
    maxWaitMs?: number;
    timeoutMs?: number;
    lockTimeoutMs?: number;
  };
}

export interface HypothesisContextSymptomRecord {
  id: string;
  ordinal: number;
  description: string;
}

export interface HypothesisInventoryFileRecord {
  id: string;
  path: string;
  objectSha: string;
  objectType: GitObjectType;
  fileMode: string;
  sizeBytes: number | null;
  isExecutable: boolean;
  language: string | null;
  category: InventoryFileCategory;
  included: true;
}

export interface HypothesisContextSymbolRecord {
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

export interface HypothesisContextDiagnosticRecord {
  id: string;
  filePath: string;
  severity: ParseDiagnosticSeverity;
  code: string;
  message: string;
  startLine: number | null;
  startColumn: number | null;
  source: ParseDiagnosticSource;
}

export interface HypothesisContextFileOutcomeRecord {
  id: string;
  path: string;
  objectSha: string;
  language: string | null;
  status: IndexFileOutcomeStatus;
  symbolCount: number;
  edgeCount: number;
  diagnosticCount: number;
  errorCode: string | null;
}

export interface HypothesisContextScope {
  investigationId: string;
  repositoryId: string;
  revisionId: string;
  commitSha: string;
  snapshotId: string;
  snapshotStorageKey: string;
  snapshotObjectFormat: string;
  indexId: string;
  generationId: string;
  generation: number;
  analyzerVersion: string;
  effectiveVersionHash: string | null;
  inventoryId: string;
  inventoryGeneration: number;
  evidenceStatus: InvestigationEvidenceStatus;
  evidenceTruncated: boolean;
  evidenceBuildDigest: string;
  bugReport: string;
  symptoms: HypothesisContextSymptomRecord[];
  eligibleFiles: HypothesisInventoryFileRecord[];
  evidenceInput: SelectHypothesisEvidenceInput;
  symbolsById: Record<string, HypothesisContextSymbolRecord>;
  diagnosticsById: Record<string, HypothesisContextDiagnosticRecord>;
  fileOutcomesById: Record<string, HypothesisContextFileOutcomeRecord>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HypothesisContextCancelledError();
  }
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Loads a generation-fenced, immutable evidence context for a COMPLETED investigation.
 * Acquires shared locks in global lock order (`repository_indexes` -> `repository_index_generations`
 * -> `investigations`) inside a single transaction to prevent concurrent purge/mutation races.
 */
export async function loadHypothesisContextScope(
  prisma: PrismaClient,
  input: LoadHypothesisContextInput,
  signal?: AbortSignal,
): Promise<HypothesisContextScope> {
  throwIfAborted(signal);
  const { maxWaitMs, timeoutMs, lockTimeoutMs } = validateHypothesisTxOptions(input.txOptions);

  const preflight = await prisma.investigation.findUnique({
    where: { id: input.investigationId },
    select: {
      id: true,
      repositoryId: true,
      indexId: true,
      generationId: true,
    },
  });
  if (!preflight) {
    throw new HypothesisContextPinError(
      'INVESTIGATION_NOT_FOUND',
      `Investigation ${input.investigationId} was not found`,
    );
  }
  if (preflight.repositoryId !== input.repositoryId) {
    throw new HypothesisContextPinError(
      'INVESTIGATION_OWNERSHIP_MISMATCH',
      `Investigation ${input.investigationId} does not belong to repository ${input.repositoryId}`,
    );
  }

  throwIfAborted(signal);

  return prisma.$transaction(
    async (tx) => {
      throwIfAborted(signal);
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);

      // 1. Global lock order: repository_indexes -> repository_index_generations -> investigations
      const indexRows = await tx.$queryRaw<
        Array<{ id: string; revisionId: string; analyzerVersion: string }>
      >`
      SELECT
        id,
        revision_id AS "revisionId",
        analyzer_version AS "analyzerVersion"
      FROM repository_indexes
      WHERE id = ${preflight.indexId}
      FOR SHARE
    `;
      const indexRow = indexRows[0];
      if (!indexRow) {
        throw new HypothesisContextPinError(
          'GENERATION_NOT_FOUND',
          `RepositoryIndex ${preflight.indexId} was not found`,
        );
      }

      const genRows = await tx.$queryRaw<
        Array<{
          id: string;
          indexId: string;
          revisionId: string;
          generation: number;
          inventoryId: string;
          status: string;
          retentionStatus: string;
          effectiveVersionHash: string | null;
        }>
      >`
      SELECT
        id,
        index_id AS "indexId",
        revision_id AS "revisionId",
        generation,
        inventory_id AS "inventoryId",
        status::text AS status,
        retention_status::text AS "retentionStatus",
        effective_version_hash AS "effectiveVersionHash"
      FROM repository_index_generations
      WHERE id = ${preflight.generationId}
      FOR SHARE
    `;
      const genRow = genRows[0];
      if (!genRow) {
        throw new HypothesisContextPinError(
          'GENERATION_NOT_FOUND',
          `RepositoryIndexGeneration ${preflight.generationId} was not found`,
        );
      }
      if (genRow.indexId !== indexRow.id || genRow.revisionId !== indexRow.revisionId) {
        throw new HypothesisContextPinError(
          'GENERATION_OWNERSHIP_MISMATCH',
          `RepositoryIndexGeneration ${genRow.id} does not match RepositoryIndex ${indexRow.id}`,
        );
      }
      if (genRow.status !== 'COMPLETED' || genRow.retentionStatus !== 'RETAINED') {
        throw new HypothesisContextPinError(
          'GENERATION_NOT_AVAILABLE',
          `RepositoryIndexGeneration ${genRow.id} is not COMPLETED and RETAINED`,
        );
      }

      const invRows = await tx.$queryRaw<
        Array<{
          id: string;
          repositoryId: string;
          revisionId: string;
          indexId: string;
          generationId: string;
          generation: number;
          status: string;
          bugReport: string;
          evidenceStatus: string | null;
          evidenceTruncated: boolean;
          evidenceBuildDigest: string | null;
        }>
      >`
      SELECT
        id,
        repository_id AS "repositoryId",
        revision_id AS "revisionId",
        index_id AS "indexId",
        generation_id AS "generationId",
        generation,
        status::text AS status,
        bug_report AS "bugReport",
        evidence_status::text AS "evidenceStatus",
        evidence_truncated AS "evidenceTruncated",
        evidence_build_digest AS "evidenceBuildDigest"
      FROM investigations
      WHERE id = ${preflight.id}
      FOR SHARE
    `;
      const invRow = invRows[0];
      if (!invRow) {
        throw new HypothesisContextPinError(
          'INVESTIGATION_NOT_FOUND',
          `Investigation ${preflight.id} was not found`,
        );
      }
      if (invRow.repositoryId !== input.repositoryId) {
        throw new HypothesisContextPinError(
          'INVESTIGATION_OWNERSHIP_MISMATCH',
          `Investigation ${invRow.id} does not belong to repository ${input.repositoryId}`,
        );
      }
      if (
        invRow.indexId !== genRow.indexId ||
        invRow.generationId !== genRow.id ||
        invRow.generation !== genRow.generation ||
        invRow.revisionId !== genRow.revisionId
      ) {
        throw new HypothesisContextPinError(
          'GENERATION_OWNERSHIP_MISMATCH',
          `Investigation ${invRow.id} pinned generation identity is inconsistent`,
        );
      }
      if (invRow.status !== 'COMPLETED') {
        throw new HypothesisContextPinError(
          'INVESTIGATION_NOT_COMPLETED',
          `Investigation ${invRow.id} is not COMPLETED (status=${invRow.status})`,
        );
      }
      if (
        !invRow.evidenceStatus ||
        !invRow.evidenceBuildDigest ||
        !SHA256_HEX_REGEX.test(invRow.evidenceBuildDigest)
      ) {
        throw new HypothesisContextPinError(
          'EVIDENCE_DIGEST_MISSING',
          `Investigation ${invRow.id} is missing a valid evidenceBuildDigest`,
        );
      }
      if (
        input.expectedEvidenceBuildDigest !== undefined &&
        invRow.evidenceBuildDigest !== input.expectedEvidenceBuildDigest
      ) {
        throw new HypothesisContextPinError(
          'EVIDENCE_DIGEST_MISMATCH',
          `Investigation ${invRow.id} evidenceBuildDigest does not match expected digest`,
        );
      }

      throwIfAborted(signal);

      // 2. Validate revision, snapshot, and inventory
      const revision = await tx.repositoryRevision.findUnique({
        where: { id: invRow.revisionId },
        select: {
          id: true,
          repositoryId: true,
          commitSha: true,
          snapshot: {
            select: {
              id: true,
              status: true,
              storageKey: true,
              objectFormat: true,
            },
          },
        },
      });
      if (!revision) {
        throw new HypothesisContextPinError(
          'REVISION_NOT_FOUND',
          `RepositoryRevision ${invRow.revisionId} was not found`,
        );
      }
      if (revision.repositoryId !== invRow.repositoryId) {
        throw new HypothesisContextPinError(
          'INVESTIGATION_OWNERSHIP_MISMATCH',
          `RepositoryRevision ${revision.id} does not belong to repository ${invRow.repositoryId}`,
        );
      }
      if (!SHA1_HEX_REGEX.test(revision.commitSha)) {
        throw new HypothesisContextPinError(
          'REVISION_COMMIT_MISMATCH',
          `RepositoryRevision ${revision.id} has an invalid commitSha`,
        );
      }
      if (input.expectedCommitSha !== undefined && revision.commitSha !== input.expectedCommitSha) {
        throw new HypothesisContextPinError(
          'REVISION_COMMIT_MISMATCH',
          `RepositoryRevision ${revision.id} commitSha does not match expected commitSha`,
        );
      }
      if (!revision.snapshot || revision.snapshot.status !== 'VERIFIED') {
        throw new HypothesisContextPinError(
          'SNAPSHOT_NOT_AVAILABLE',
          `RepositorySnapshot for revision ${revision.id} is missing or not VERIFIED`,
        );
      }

      const inventory = await tx.repositoryInventory.findUnique({
        where: { id: genRow.inventoryId },
        select: {
          id: true,
          revisionId: true,
          generation: true,
          status: true,
        },
      });
      if (
        !inventory ||
        inventory.revisionId !== invRow.revisionId ||
        inventory.status !== 'COMPLETED'
      ) {
        throw new HypothesisContextPinError(
          'INVENTORY_NOT_AVAILABLE',
          `RepositoryInventory ${genRow.inventoryId} is missing, mismatched, or not COMPLETED`,
        );
      }

      throwIfAborted(signal);

      // 3. Load bounded symptoms and persisted evidence graph (limit + 1 overflow probes)
      const symptomRows = await tx.investigationSymptom.findMany({
        where: { investigationId: invRow.id },
        orderBy: { ordinal: 'asc' },
        take: MAX_SYMPTOMS + 1,
        select: {
          id: true,
          ordinal: true,
          description: true,
        },
      });
      if (symptomRows.length > MAX_SYMPTOMS) {
        throw new HypothesisContextPinError(
          'SYMPTOMS_OVERFLOW',
          `Investigation symptom count exceeds maximum bound of ${MAX_SYMPTOMS}`,
        );
      }

      const itemRows = await tx.investigationEvidenceItem.findMany({
        where: { investigationId: invRow.id },
        orderBy: [{ hopDistance: 'asc' }, { relevanceScore: 'desc' }, { evidenceKey: 'asc' }],
        take: MAX_EVIDENCE_ITEMS + 1,
        select: {
          id: true,
          indexId: true,
          generation: true,
          evidenceKey: true,
          itemKind: true,
          factStatus: true,
          attributionSummary: true,
          hopDistance: true,
          relevanceScore: true,
          label: true,
          filePath: true,
          externalPackage: true,
          symbolId: true,
          diagnosticId: true,
          fileOutcomeId: true,
        },
      });
      if (itemRows.length > MAX_EVIDENCE_ITEMS) {
        throw new HypothesisContextPinError(
          'EVIDENCE_ITEMS_OVERFLOW',
          `Investigation evidence item count exceeds maximum bound of ${MAX_EVIDENCE_ITEMS}`,
        );
      }

      const edgeRows = await tx.investigationEvidenceEdge.findMany({
        where: { investigationId: invRow.id },
        orderBy: [{ hopDistance: 'asc' }, { edgeKey: 'asc' }],
        take: MAX_EVIDENCE_EDGES + 1,
        select: {
          id: true,
          indexId: true,
          generation: true,
          edgeKey: true,
          sourceItemId: true,
          targetItemId: true,
          relationType: true,
          factStatus: true,
          directionFromSeed: true,
          resolutionStatus: true,
          resolutionReason: true,
          hopDistance: true,
          symbolEdgeId: true,
          moduleEdgeId: true,
        },
      });
      if (edgeRows.length > MAX_EVIDENCE_EDGES) {
        throw new HypothesisContextPinError(
          'EVIDENCE_EDGES_OVERFLOW',
          `Investigation evidence edge count exceeds maximum bound of ${MAX_EVIDENCE_EDGES}`,
        );
      }

      const provenanceRows = await tx.investigationEvidenceProvenance.findMany({
        where: { investigationId: invRow.id },
        orderBy: [{ hopDistance: 'asc' }, { provenanceKey: 'asc' }],
        take: MAX_EVIDENCE_PROVENANCE + 1,
        select: {
          id: true,
          indexId: true,
          generation: true,
          evidenceItemId: true,
          symptomId: true,
          localizationId: true,
          provenanceKey: true,
          role: true,
          attributionCertainty: true,
          hopDistance: true,
        },
      });
      if (provenanceRows.length > MAX_EVIDENCE_PROVENANCE) {
        throw new HypothesisContextPinError(
          'EVIDENCE_PROVENANCE_OVERFLOW',
          `Investigation evidence provenance count exceeds maximum bound of ${MAX_EVIDENCE_PROVENANCE}`,
        );
      }

      for (const row of itemRows) {
        if (row.indexId !== genRow.indexId || row.generation !== genRow.generation) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Evidence item ${row.id} does not belong to pinned generation`,
          );
        }
      }
      for (const row of edgeRows) {
        if (row.indexId !== genRow.indexId || row.generation !== genRow.generation) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Evidence edge ${row.id} does not belong to pinned generation`,
          );
        }
      }
      for (const row of provenanceRows) {
        if (row.indexId !== genRow.indexId || row.generation !== genRow.generation) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Evidence provenance ${row.id} does not belong to pinned generation`,
          );
        }
      }

      throwIfAborted(signal);

      // 4. Load bounded canonical symbol, diagnostic, file-outcome, and eligible inventory metadata
      const symbolIds = Array.from(
        new Set(itemRows.map((r) => r.symbolId).filter((v): v is string => v !== null)),
      ).sort(compareLex);
      const diagnosticIds = Array.from(
        new Set(itemRows.map((r) => r.diagnosticId).filter((v): v is string => v !== null)),
      ).sort(compareLex);
      const fileOutcomeIds = Array.from(
        new Set(itemRows.map((r) => r.fileOutcomeId).filter((v): v is string => v !== null)),
      ).sort(compareLex);

      const symbolRows =
        symbolIds.length === 0
          ? []
          : await tx.repositorySymbol.findMany({
              where: {
                indexId: genRow.indexId,
                generation: genRow.generation,
                symbolId: { in: symbolIds },
              },
              orderBy: { symbolId: 'asc' },
              take: symbolIds.length,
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

      const diagnosticRows =
        diagnosticIds.length === 0
          ? []
          : await tx.repositoryIndexDiagnostic.findMany({
              where: {
                indexId: genRow.indexId,
                generation: genRow.generation,
                id: { in: diagnosticIds },
              },
              orderBy: { id: 'asc' },
              take: diagnosticIds.length,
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

      const fileOutcomeRows =
        fileOutcomeIds.length === 0
          ? []
          : await tx.repositoryIndexFileOutcome.findMany({
              where: {
                indexId: genRow.indexId,
                generation: genRow.generation,
                id: { in: fileOutcomeIds },
              },
              orderBy: { id: 'asc' },
              take: fileOutcomeIds.length,
              select: {
                id: true,
                path: true,
                objectSha: true,
                language: true,
                status: true,
                symbolCount: true,
                edgeCount: true,
                diagnosticCount: true,
                errorCode: true,
              },
            });

      const symbolsById: Record<string, HypothesisContextSymbolRecord> = {};
      for (const s of symbolRows) {
        symbolsById[s.symbolId] = {
          symbolId: s.symbolId,
          filePath: s.filePath,
          name: s.name,
          fullyQualifiedName: s.fullyQualifiedName,
          kind: s.kind as SymbolKind,
          startLine: s.startLine,
          startColumn: s.startColumn,
          endLine: s.endLine,
          endColumn: s.endColumn,
        };
      }
      for (const expectedSymbolId of symbolIds) {
        if (!symbolsById[expectedSymbolId]) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Referenced symbol ${expectedSymbolId} does not exist in pinned generation`,
          );
        }
      }

      const diagnosticsById: Record<string, HypothesisContextDiagnosticRecord> = {};
      for (const d of diagnosticRows) {
        diagnosticsById[d.id] = {
          id: d.id,
          filePath: d.filePath,
          severity: d.severity as ParseDiagnosticSeverity,
          code: d.code,
          message: d.message,
          startLine: d.startLine,
          startColumn: d.startColumn,
          source: d.source as ParseDiagnosticSource,
        };
      }
      for (const expectedDiagId of diagnosticIds) {
        if (!diagnosticsById[expectedDiagId]) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Referenced diagnostic ${expectedDiagId} does not exist in pinned generation`,
          );
        }
      }

      const fileOutcomesById: Record<string, HypothesisContextFileOutcomeRecord> = {};
      for (const f of fileOutcomeRows) {
        fileOutcomesById[f.id] = {
          id: f.id,
          path: f.path,
          objectSha: f.objectSha,
          language: f.language,
          status: f.status,
          symbolCount: f.symbolCount,
          edgeCount: f.edgeCount,
          diagnosticCount: f.diagnosticCount,
          errorCode: f.errorCode,
        };
      }
      for (const expectedOutcomeId of fileOutcomeIds) {
        if (!fileOutcomesById[expectedOutcomeId]) {
          throw new HypothesisContextPinError(
            'CROSS_GENERATION_EVIDENCE_REFERENCE',
            `Referenced file outcome ${expectedOutcomeId} does not exist in pinned generation`,
          );
        }
      }

      throwIfAborted(signal);

      const referencedPaths = Array.from(
        new Set([
          ...itemRows.map((r) => r.filePath).filter((p): p is string => p !== null),
          ...symbolRows.map((s) => s.filePath),
          ...diagnosticRows.map((d) => d.filePath),
          ...fileOutcomeRows.map((f) => f.path),
        ]),
      ).sort(compareLex);

      const eligibleFileRows =
        referencedPaths.length === 0
          ? []
          : await tx.repositoryInventoryFile.findMany({
              where: {
                inventoryId: inventory.id,
                generation: inventory.generation,
                included: true,
                path: { in: referencedPaths },
              },
              orderBy: { path: 'asc' },
              take: referencedPaths.length,
              select: {
                id: true,
                path: true,
                objectSha: true,
                objectType: true,
                fileMode: true,
                sizeBytes: true,
                isExecutable: true,
                language: true,
                category: true,
                included: true,
              },
            });

      const eligibleFiles: HypothesisInventoryFileRecord[] = eligibleFileRows
        .filter((f) => f.included)
        .map((f) => ({
          id: f.id,
          path: f.path,
          objectSha: f.objectSha,
          objectType: f.objectType as GitObjectType,
          fileMode: f.fileMode,
          sizeBytes: f.sizeBytes,
          isExecutable: f.isExecutable,
          language: f.language,
          category: f.category as InventoryFileCategory,
          included: true as const,
        }));

      const items: SelectableEvidenceItem[] = itemRows.map((r) => ({
        id: r.id,
        evidenceKey: r.evidenceKey,
        itemKind: r.itemKind as EvidenceItemKind,
        factStatus: r.factStatus as RepositoryFactStatus,
        attributionSummary: r.attributionSummary as SymptomAttributionCertainty,
        hopDistance: r.hopDistance,
        relevanceScore: r.relevanceScore,
        label: r.label,
        filePath: r.filePath,
        externalPackage: r.externalPackage,
        symbolId: r.symbolId,
        diagnosticId: r.diagnosticId,
        fileOutcomeId: r.fileOutcomeId,
      }));

      const edges: SelectableEvidenceEdge[] = edgeRows.map((r) => ({
        id: r.id,
        edgeKey: r.edgeKey,
        sourceItemId: r.sourceItemId,
        targetItemId: r.targetItemId,
        relationType: r.relationType as EvidenceRelationType,
        factStatus: r.factStatus as RepositoryFactStatus,
        directionFromSeed: r.directionFromSeed as EvidenceDirection,
        resolutionStatus: r.resolutionStatus,
        resolutionReason: r.resolutionReason,
        hopDistance: r.hopDistance,
        symbolEdgeId: r.symbolEdgeId,
        moduleEdgeId: r.moduleEdgeId,
      }));

      const provenance: SelectableEvidenceProvenance[] = provenanceRows.map((r) => ({
        id: r.id,
        evidenceItemId: r.evidenceItemId,
        symptomId: r.symptomId,
        localizationId: r.localizationId,
        provenanceKey: r.provenanceKey,
        role: r.role as EvidenceProvenanceRole,
        attributionCertainty: r.attributionCertainty as SymptomAttributionCertainty,
        hopDistance: r.hopDistance,
      }));

      return {
        investigationId: invRow.id,
        repositoryId: invRow.repositoryId,
        revisionId: invRow.revisionId,
        commitSha: revision.commitSha,
        snapshotId: revision.snapshot.id,
        snapshotStorageKey: revision.snapshot.storageKey,
        snapshotObjectFormat: revision.snapshot.objectFormat,
        indexId: invRow.indexId,
        generationId: invRow.generationId,
        generation: invRow.generation,
        analyzerVersion: indexRow.analyzerVersion,
        effectiveVersionHash: genRow.effectiveVersionHash,
        inventoryId: inventory.id,
        inventoryGeneration: inventory.generation,
        evidenceStatus: invRow.evidenceStatus as InvestigationEvidenceStatus,
        evidenceTruncated: invRow.evidenceTruncated,
        evidenceBuildDigest: invRow.evidenceBuildDigest,
        bugReport: invRow.bugReport,
        symptoms: symptomRows,
        eligibleFiles,
        evidenceInput: {
          items,
          edges,
          provenance,
        },
        symbolsById,
        diagnosticsById,
        fileOutcomesById,
      };
    },
    { maxWait: maxWaitMs, timeout: timeoutMs },
  );
}
