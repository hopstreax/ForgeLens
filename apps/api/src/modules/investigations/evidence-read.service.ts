import {
  EVIDENCE_CONTRACT_VERSION,
  type EvidenceEdgeCursor,
  EvidenceEdgeCursorSchema,
  type EvidenceItemCursor,
  EvidenceItemCursorSchema,
  type EvidenceLocalizationContextDto,
  type EvidenceProvenanceRole,
  type GetInvestigationResponse,
  INVESTIGATION_CONTRACT_VERSION,
  type InvestigationEvidenceEdgeReadDto,
  type InvestigationEvidenceItemReadDto,
  type InvestigationEvidenceProvenanceDto,
  type InvestigationEvidenceStatus,
  type ListEvidenceEdgesQuery,
  type ListEvidenceEdgesResponse,
  type ListEvidenceItemsQuery,
  type ListEvidenceItemsResponse,
  type ListSymptomEvidenceQuery,
  type ListSymptomEvidenceResponse,
  type LocalizationCertainty,
  type LocalizationMatchKind,
  MAX_INLINE_PROVENANCE_PER_ITEM,
  type SymptomAttributionCertainty,
  type SymptomEvidenceCursor,
  SymptomEvidenceCursorSchema,
} from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import type { z } from 'zod';
import { AppError } from '../../errors.js';
import { toInvestigationDto } from './investigation.service.js';

type InvestigationEvidenceItemWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['investigationEvidenceItem']['findMany']>[0]>['where']
>;
type InvestigationEvidenceEdgeWhereInput = NonNullable<
  NonNullable<Parameters<PrismaClient['investigationEvidenceEdge']['findMany']>[0]>['where']
>;

const RANK_TO_ATTRIBUTION: Record<number, SymptomAttributionCertainty> = {
  6: 'EXACT_SEED',
  5: 'FILE_SEED',
  4: 'AMBIGUOUS_SEED',
  3: 'TRAVERSAL_FROM_EXACT',
  2: 'TRAVERSAL_FROM_AMBIGUOUS',
  1: 'CONTEXT_ONLY',
};

export function attributionRankToCertainty(rank: number): SymptomAttributionCertainty {
  return RANK_TO_ATTRIBUTION[rank] ?? 'CONTEXT_ONLY';
}

export function encodeEvidenceCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeEvidenceCursor<T extends z.ZodTypeAny>(
  raw: string,
  schema: T,
  validateBinding: (parsed: z.infer<T>) => boolean,
): z.infer<T> {
  let decodedJson: unknown;
  try {
    const text = Buffer.from(raw, 'base64url').toString('utf8');
    decodedJson = JSON.parse(text);
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor is malformed');
  }

  const parsed = schema.safeParse(decodedJson);
  if (!parsed.success || !validateBinding(parsed.data)) {
    throw new AppError(400, 'INVALID_CURSOR', 'Cursor is invalid for this query');
  }
  return parsed.data;
}

export async function resolveInvestigationScope(
  prisma: PrismaClient,
  input: { repositoryId: string; investigationId: string },
) {
  const investigation = await prisma.investigation.findUnique({
    where: { id: input.investigationId },
    include: {
      symptoms: { orderBy: { ordinal: 'asc' } },
    },
  });

  if (!investigation || investigation.repositoryId !== input.repositoryId) {
    throw new AppError(
      404,
      'INVESTIGATION_NOT_FOUND',
      `Investigation ${input.investigationId} was not found for repository ${input.repositoryId}`,
    );
  }

  return investigation;
}

function assertEvidenceReadable(
  investigation: Awaited<ReturnType<typeof resolveInvestigationScope>>,
): InvestigationEvidenceStatus {
  if (investigation.status === 'QUEUED' || investigation.status === 'RUNNING') {
    throw new AppError(
      409,
      'EVIDENCE_NOT_READY',
      `Evidence for investigation ${investigation.id} is not ready while status is ${investigation.status}`,
    );
  }

  if (investigation.status !== 'COMPLETED' || investigation.evidenceStatus === null) {
    throw new AppError(
      409,
      'EVIDENCE_UNAVAILABLE',
      `Evidence for investigation ${investigation.id} is unavailable (status=${investigation.status})`,
    );
  }

  return investigation.evidenceStatus;
}

export async function getInvestigationSummary(
  prisma: PrismaClient,
  input: { repositoryId: string; investigationId: string },
): Promise<GetInvestigationResponse> {
  const inv = await resolveInvestigationScope(prisma, input);

  const evidenceCounts =
    inv.status === 'COMPLETED'
      ? await Promise.all([
          prisma.investigationEvidenceItem.count({ where: { investigationId: inv.id } }),
          prisma.investigationEvidenceEdge.count({ where: { investigationId: inv.id } }),
          prisma.investigationEvidenceProvenance.count({ where: { investigationId: inv.id } }),
        ]).then(([items, edges, provenance]) => ({ items, edges, provenance }))
      : null;

  const base = toInvestigationDto(inv);
  return {
    contractVersion: INVESTIGATION_CONTRACT_VERSION,
    investigation: {
      ...base,
      attemptCount: inv.attemptCount,
      startedAt: inv.startedAt ? inv.startedAt.toISOString() : null,
      completedAt: inv.completedAt ? inv.completedAt.toISOString() : null,
      durationMs: inv.durationMs,
      errorCode: inv.errorCode,
      errorMessage: inv.errorMessage,
      evidenceCounts,
    },
  };
}

interface HydratedProvenanceRow {
  id: string;
  evidenceItemId: string;
  symptomId: string;
  localizationId: string | null;
  provenanceKey: string;
  role: EvidenceProvenanceRole;
  attributionCertainty: SymptomAttributionCertainty;
  hopDistance: number;
  createdAt: Date;
  totalCount: number;
  maxAttrRank: number;
  locId: string | null;
  locKey: string | null;
  locFilePath: string | null;
  locStartLine: number | null;
  locStartColumn: number | null;
  locMatchKind: LocalizationMatchKind | null;
  locCertainty: LocalizationCertainty | null;
  locScore: number | null;
}

async function hydrateItemProvenanceBatch(
  prisma: PrismaClient,
  investigationId: string,
  itemIds: readonly string[],
  options: { symptomId?: string } = {},
): Promise<{
  provenanceByItemId: Map<string, InvestigationEvidenceProvenanceDto[]>;
  countByItemId: Map<string, number>;
  derivedAttributionByItemId: Map<string, SymptomAttributionCertainty>;
}> {
  const provenanceByItemId = new Map<string, InvestigationEvidenceProvenanceDto[]>();
  const countByItemId = new Map<string, number>();
  const derivedAttributionByItemId = new Map<string, SymptomAttributionCertainty>();

  if (itemIds.length === 0) {
    return { provenanceByItemId, countByItemId, derivedAttributionByItemId };
  }

  const rows = options.symptomId
    ? await prisma.$queryRaw<HydratedProvenanceRow[]>`
        WITH ranked AS (
          SELECT
            p.id,
            p.evidence_item_id AS "evidenceItemId",
            p.symptom_id AS "symptomId",
            p.localization_id AS "localizationId",
            p.provenance_key AS "provenanceKey",
            p.role::text AS role,
            p.attribution_certainty::text AS "attributionCertainty",
            p.hop_distance AS "hopDistance",
            p.created_at AS "createdAt",
            ROW_NUMBER() OVER (
              PARTITION BY p.evidence_item_id
              ORDER BY p.hop_distance ASC, p.provenance_key ASC
            ) AS rn,
            COUNT(*) OVER (PARTITION BY p.evidence_item_id)::int AS "totalCount",
            MAX(
              CASE p.attribution_certainty
                WHEN 'EXACT_SEED' THEN 6
                WHEN 'FILE_SEED' THEN 5
                WHEN 'AMBIGUOUS_SEED' THEN 4
                WHEN 'TRAVERSAL_FROM_EXACT' THEN 3
                WHEN 'TRAVERSAL_FROM_AMBIGUOUS' THEN 2
                ELSE 1
              END
            ) OVER (PARTITION BY p.evidence_item_id)::int AS "maxAttrRank",
            l.id AS "locId",
            l.localization_key AS "locKey",
            l.file_path AS "locFilePath",
            l.start_line AS "locStartLine",
            l.start_column AS "locStartColumn",
            l.match_kind::text AS "locMatchKind",
            l.certainty::text AS "locCertainty",
            l.score AS "locScore"
          FROM investigation_evidence_provenance p
          LEFT JOIN investigation_localizations l
            ON l.investigation_id = p.investigation_id
           AND l.symptom_id = p.symptom_id
           AND l.id = p.localization_id
          WHERE p.investigation_id = ${investigationId}
            AND p.symptom_id = ${options.symptomId}
            AND p.evidence_item_id = ANY(${itemIds as string[]}::text[])
        )
        SELECT *
        FROM ranked
        WHERE rn <= ${MAX_INLINE_PROVENANCE_PER_ITEM}
        ORDER BY "evidenceItemId" ASC, "hopDistance" ASC, "provenanceKey" ASC
      `
    : await prisma.$queryRaw<HydratedProvenanceRow[]>`
        WITH ranked AS (
          SELECT
            p.id,
            p.evidence_item_id AS "evidenceItemId",
            p.symptom_id AS "symptomId",
            p.localization_id AS "localizationId",
            p.provenance_key AS "provenanceKey",
            p.role::text AS role,
            p.attribution_certainty::text AS "attributionCertainty",
            p.hop_distance AS "hopDistance",
            p.created_at AS "createdAt",
            ROW_NUMBER() OVER (
              PARTITION BY p.evidence_item_id
              ORDER BY p.hop_distance ASC, p.provenance_key ASC
            ) AS rn,
            COUNT(*) OVER (PARTITION BY p.evidence_item_id)::int AS "totalCount",
            MAX(
              CASE p.attribution_certainty
                WHEN 'EXACT_SEED' THEN 6
                WHEN 'FILE_SEED' THEN 5
                WHEN 'AMBIGUOUS_SEED' THEN 4
                WHEN 'TRAVERSAL_FROM_EXACT' THEN 3
                WHEN 'TRAVERSAL_FROM_AMBIGUOUS' THEN 2
                ELSE 1
              END
            ) OVER (PARTITION BY p.evidence_item_id)::int AS "maxAttrRank",
            NULL::text AS "locId",
            NULL::text AS "locKey",
            NULL::text AS "locFilePath",
            NULL::int AS "locStartLine",
            NULL::int AS "locStartColumn",
            NULL::text AS "locMatchKind",
            NULL::text AS "locCertainty",
            NULL::int AS "locScore"
          FROM investigation_evidence_provenance p
          WHERE p.investigation_id = ${investigationId}
            AND p.evidence_item_id = ANY(${itemIds as string[]}::text[])
        )
        SELECT *
        FROM ranked
        WHERE rn <= ${MAX_INLINE_PROVENANCE_PER_ITEM}
        ORDER BY "evidenceItemId" ASC, "hopDistance" ASC, "provenanceKey" ASC
      `;

  for (const row of rows) {
    countByItemId.set(row.evidenceItemId, row.totalCount);
    derivedAttributionByItemId.set(row.evidenceItemId, attributionRankToCertainty(row.maxAttrRank));

    let localization: EvidenceLocalizationContextDto | null | undefined = undefined;
    if (options.symptomId) {
      localization =
        row.locId &&
        row.locKey &&
        row.locFilePath &&
        row.locMatchKind &&
        row.locCertainty &&
        row.locScore !== null
          ? {
              localizationId: row.locId,
              localizationKey: row.locKey,
              filePath: row.locFilePath,
              startLine: row.locStartLine,
              startColumn: row.locStartColumn,
              matchKind: row.locMatchKind,
              certainty: row.locCertainty,
              score: row.locScore,
            }
          : null;
    }

    const dto: InvestigationEvidenceProvenanceDto = {
      id: row.id,
      evidenceItemId: row.evidenceItemId,
      symptomId: row.symptomId,
      localizationId: row.localizationId,
      provenanceKey: row.provenanceKey,
      role: row.role,
      attributionCertainty: row.attributionCertainty,
      hopDistance: row.hopDistance,
      ...(localization !== undefined ? { localization } : {}),
      createdAt: row.createdAt.toISOString(),
    };

    const list = provenanceByItemId.get(row.evidenceItemId) ?? [];
    list.push(dto);
    provenanceByItemId.set(row.evidenceItemId, list);
  }

  return { provenanceByItemId, countByItemId, derivedAttributionByItemId };
}

function buildItemKeysetWhere(cursor: {
  hopDistance: number;
  relevanceScore: number;
  evidenceKey: string;
}): InvestigationEvidenceItemWhereInput {
  return {
    OR: [
      { hopDistance: { gt: cursor.hopDistance } },
      {
        hopDistance: cursor.hopDistance,
        relevanceScore: { lt: cursor.relevanceScore },
      },
      {
        hopDistance: cursor.hopDistance,
        relevanceScore: cursor.relevanceScore,
        evidenceKey: { gt: cursor.evidenceKey },
      },
    ],
  };
}

export async function listInvestigationEvidenceItems(
  prisma: PrismaClient,
  input: { repositoryId: string; investigationId: string; query: ListEvidenceItemsQuery },
): Promise<ListEvidenceItemsResponse> {
  const inv = await resolveInvestigationScope(prisma, input);
  const evidenceStatus = assertEvidenceReadable(inv);
  const { query } = input;

  const activeFilters: EvidenceItemCursor['filters'] = {
    itemKind: query.itemKind ?? null,
    factStatus: query.factStatus ?? null,
    attributionSummary: query.attributionSummary ?? null,
    hopDistance: query.hopDistance ?? null,
  };

  const cursor = query.cursor
    ? decodeEvidenceCursor(
        query.cursor,
        EvidenceItemCursorSchema,
        (c) =>
          c.investigationId === inv.id &&
          c.filters.itemKind === activeFilters.itemKind &&
          c.filters.factStatus === activeFilters.factStatus &&
          c.filters.attributionSummary === activeFilters.attributionSummary &&
          c.filters.hopDistance === activeFilters.hopDistance,
      )
    : null;

  const where: InvestigationEvidenceItemWhereInput = {
    investigationId: inv.id,
    ...(query.itemKind ? { itemKind: query.itemKind } : {}),
    ...(query.factStatus ? { factStatus: query.factStatus } : {}),
    ...(query.attributionSummary ? { attributionSummary: query.attributionSummary } : {}),
    ...(query.hopDistance !== undefined ? { hopDistance: query.hopDistance } : {}),
    ...(cursor ? buildItemKeysetWhere(cursor) : {}),
  };

  const rows = await prisma.investigationEvidenceItem.findMany({
    where,
    orderBy: [{ hopDistance: 'asc' }, { relevanceScore: 'desc' }, { evidenceKey: 'asc' }],
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  const { provenanceByItemId, countByItemId, derivedAttributionByItemId } =
    await hydrateItemProvenanceBatch(
      prisma,
      inv.id,
      pageRows.map((r) => r.id),
    );

  const items: InvestigationEvidenceItemReadDto[] = pageRows.map((row) => {
    const provenance = provenanceByItemId.get(row.id) ?? [];
    const provenanceCount = countByItemId.get(row.id) ?? 0;
    const derivedAttribution = derivedAttributionByItemId.get(row.id) ?? row.attributionSummary;
    return {
      id: row.id,
      investigationId: row.investigationId,
      indexId: row.indexId,
      generation: row.generation,
      evidenceKey: row.evidenceKey,
      itemKind: row.itemKind,
      factStatus: row.factStatus,
      attributionSummary: derivedAttribution,
      hopDistance: row.hopDistance,
      relevanceScore: row.relevanceScore,
      label: row.label,
      filePath: row.filePath,
      externalPackage: row.externalPackage,
      symbolId: row.symbolId,
      diagnosticId: row.diagnosticId,
      fileOutcomeId: row.fileOutcomeId,
      provenance,
      provenanceCount,
      provenanceTruncated: provenanceCount > provenance.length,
      createdAt: row.createdAt.toISOString(),
    };
  });

  const nextCursor =
    hasMore && lastRow
      ? encodeEvidenceCursor({
          v: 1,
          endpoint: 'EVIDENCE_ITEMS',
          investigationId: inv.id,
          filters: activeFilters,
          hopDistance: lastRow.hopDistance,
          relevanceScore: lastRow.relevanceScore,
          evidenceKey: lastRow.evidenceKey,
        } satisfies EvidenceItemCursor)
      : null;

  return {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    investigationId: inv.id,
    indexId: inv.indexId,
    generation: inv.generation,
    evidenceStatus,
    evidenceTruncated: inv.evidenceTruncated,
    items,
    nextCursor,
    hasMore,
  };
}

export async function listInvestigationEvidenceEdges(
  prisma: PrismaClient,
  input: { repositoryId: string; investigationId: string; query: ListEvidenceEdgesQuery },
): Promise<ListEvidenceEdgesResponse> {
  const inv = await resolveInvestigationScope(prisma, input);
  assertEvidenceReadable(inv);
  const { query } = input;

  const activeFilters: EvidenceEdgeCursor['filters'] = {
    relationType: query.relationType ?? null,
    factStatus: query.factStatus ?? null,
    directionFromSeed: query.directionFromSeed ?? null,
  };

  const cursor = query.cursor
    ? decodeEvidenceCursor(
        query.cursor,
        EvidenceEdgeCursorSchema,
        (c) =>
          c.investigationId === inv.id &&
          c.filters.relationType === activeFilters.relationType &&
          c.filters.factStatus === activeFilters.factStatus &&
          c.filters.directionFromSeed === activeFilters.directionFromSeed,
      )
    : null;

  const where: InvestigationEvidenceEdgeWhereInput = {
    investigationId: inv.id,
    ...(query.relationType ? { relationType: query.relationType } : {}),
    ...(query.factStatus ? { factStatus: query.factStatus } : {}),
    ...(query.directionFromSeed ? { directionFromSeed: query.directionFromSeed } : {}),
    ...(cursor
      ? {
          OR: [
            { hopDistance: { gt: cursor.hopDistance } },
            {
              hopDistance: cursor.hopDistance,
              edgeKey: { gt: cursor.edgeKey },
            },
          ],
        }
      : {}),
  };

  const rows = await prisma.investigationEvidenceEdge.findMany({
    where,
    include: {
      sourceItem: { select: { evidenceKey: true } },
      targetItem: { select: { evidenceKey: true } },
    },
    orderBy: [{ hopDistance: 'asc' }, { edgeKey: 'asc' }],
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  const edges: InvestigationEvidenceEdgeReadDto[] = pageRows.map((row) => ({
    id: row.id,
    investigationId: row.investigationId,
    indexId: row.indexId,
    generation: row.generation,
    edgeKey: row.edgeKey,
    sourceItemId: row.sourceItemId,
    targetItemId: row.targetItemId,
    sourceItemKey: row.sourceItem.evidenceKey,
    targetItemKey: row.targetItem.evidenceKey,
    relationType: row.relationType,
    factStatus: row.factStatus,
    directionFromSeed: row.directionFromSeed,
    resolutionStatus: row.resolutionStatus,
    resolutionReason: row.resolutionReason,
    hopDistance: row.hopDistance,
    symbolEdgeId: row.symbolEdgeId,
    moduleEdgeId: row.moduleEdgeId,
    createdAt: row.createdAt.toISOString(),
  }));

  const nextCursor =
    hasMore && lastRow
      ? encodeEvidenceCursor({
          v: 1,
          endpoint: 'EVIDENCE_EDGES',
          investigationId: inv.id,
          filters: activeFilters,
          hopDistance: lastRow.hopDistance,
          edgeKey: lastRow.edgeKey,
        } satisfies EvidenceEdgeCursor)
      : null;

  return {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    investigationId: inv.id,
    indexId: inv.indexId,
    generation: inv.generation,
    edges,
    nextCursor,
    hasMore,
  };
}

export async function listSymptomEvidence(
  prisma: PrismaClient,
  input: {
    repositoryId: string;
    investigationId: string;
    symptomId: string;
    query: ListSymptomEvidenceQuery;
  },
): Promise<ListSymptomEvidenceResponse> {
  const inv = await resolveInvestigationScope(prisma, input);
  const evidenceStatus = assertEvidenceReadable(inv);

  const ownsSymptom = inv.symptoms.some((s) => s.id === input.symptomId);
  if (!ownsSymptom) {
    throw new AppError(
      404,
      'SYMPTOM_NOT_FOUND',
      `Symptom ${input.symptomId} was not found for investigation ${inv.id}`,
    );
  }

  const { query } = input;
  const activeFilters: SymptomEvidenceCursor['filters'] = {
    itemKind: query.itemKind ?? null,
    factStatus: query.factStatus ?? null,
  };

  const cursor = query.cursor
    ? decodeEvidenceCursor(
        query.cursor,
        SymptomEvidenceCursorSchema,
        (c) =>
          c.investigationId === inv.id &&
          c.symptomId === input.symptomId &&
          c.filters.itemKind === activeFilters.itemKind &&
          c.filters.factStatus === activeFilters.factStatus,
      )
    : null;

  const where: InvestigationEvidenceItemWhereInput = {
    investigationId: inv.id,
    provenance: { some: { symptomId: input.symptomId } },
    ...(query.itemKind ? { itemKind: query.itemKind } : {}),
    ...(query.factStatus ? { factStatus: query.factStatus } : {}),
    ...(cursor ? buildItemKeysetWhere(cursor) : {}),
  };

  const rows = await prisma.investigationEvidenceItem.findMany({
    where,
    orderBy: [{ hopDistance: 'asc' }, { relevanceScore: 'desc' }, { evidenceKey: 'asc' }],
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  const { provenanceByItemId, countByItemId, derivedAttributionByItemId } =
    await hydrateItemProvenanceBatch(
      prisma,
      inv.id,
      pageRows.map((r) => r.id),
      { symptomId: input.symptomId },
    );

  const items: InvestigationEvidenceItemReadDto[] = pageRows.map((row) => {
    const provenance = provenanceByItemId.get(row.id) ?? [];
    const provenanceCount = countByItemId.get(row.id) ?? 0;
    const derivedAttribution = derivedAttributionByItemId.get(row.id) ?? row.attributionSummary;
    return {
      id: row.id,
      investigationId: row.investigationId,
      indexId: row.indexId,
      generation: row.generation,
      evidenceKey: row.evidenceKey,
      itemKind: row.itemKind,
      factStatus: row.factStatus,
      attributionSummary: derivedAttribution,
      hopDistance: row.hopDistance,
      relevanceScore: row.relevanceScore,
      label: row.label,
      filePath: row.filePath,
      externalPackage: row.externalPackage,
      symbolId: row.symbolId,
      diagnosticId: row.diagnosticId,
      fileOutcomeId: row.fileOutcomeId,
      provenance,
      provenanceCount,
      provenanceTruncated: provenanceCount > provenance.length,
      createdAt: row.createdAt.toISOString(),
    };
  });

  const nextCursor =
    hasMore && lastRow
      ? encodeEvidenceCursor({
          v: 1,
          endpoint: 'SYMPTOM_EVIDENCE',
          investigationId: inv.id,
          symptomId: input.symptomId,
          filters: activeFilters,
          hopDistance: lastRow.hopDistance,
          relevanceScore: lastRow.relevanceScore,
          evidenceKey: lastRow.evidenceKey,
        } satisfies SymptomEvidenceCursor)
      : null;

  return {
    contractVersion: EVIDENCE_CONTRACT_VERSION,
    investigationId: inv.id,
    symptomId: input.symptomId,
    indexId: inv.indexId,
    generation: inv.generation,
    evidenceStatus,
    evidenceTruncated: inv.evidenceTruncated,
    items,
    nextCursor,
    hasMore,
  };
}
