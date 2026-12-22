import type {
  EvidenceDirection,
  EvidenceExhaustedBudget,
  EvidenceItemKind,
  EvidenceProvenanceRole,
  EvidenceRelationType,
  InvestigationEvidenceStatus,
  RepositoryFactStatus,
  SymptomAttributionCertainty,
} from '@forgelens/contracts';
import {
  DEFAULT_EVIDENCE_BUDGETS,
  type EvidenceBudgets,
  type EvidenceBudgetStats,
  EvidenceBudgetTracker,
} from './evidence-budgets.js';
import {
  computeCanonicalEvidenceBuildDigest,
  computeEvidenceEdgeKey,
  computeEvidenceItemKey,
  computeEvidenceProvenanceKey,
  computeEvidenceRelevanceScore,
  type EvidenceSeedInput,
  mergeRepositoryFactStatus,
  pickStrongerAttributionCertainty,
  seedCertaintyToAttribution,
  sortEvidenceSeedsDeterministically,
} from './evidence-identity.js';
import {
  type EvidenceLookupPort,
  type EvidenceSymbolRecord,
  type PinnedEvidenceScope,
  EvidenceCancelledError,
  EvidenceIntegrityError,
} from './prisma-evidence-lookup.js';
import { getAllowedSymbolEdgeKinds, RoundRobinTaskQueue } from './evidence-traversal-planner.js';

export interface BuildInvestigationEvidenceInput {
  investigationId: string;
  repositoryId: string;
  revisionId: string;
  indexId: string;
  generationId: string;
  generation: number;
  claimToken?: string;
  symptoms: readonly { id: string; ordinal: number; description: string }[];
  localizations: readonly EvidenceSeedInput[];
}

export interface BuiltEvidenceItem {
  evidenceKey: string;
  itemKind: EvidenceItemKind;
  factStatus: RepositoryFactStatus;
  attributionSummary: SymptomAttributionCertainty;
  hopDistance: number;
  relevanceScore: number;
  label: string;
  filePath: string | null;
  externalPackage: string | null;
  symbolId: string | null;
  diagnosticId: string | null;
  fileOutcomeId: string | null;
}

export interface BuiltEvidenceEdge {
  edgeKey: string;
  sourceItemKey: string;
  targetItemKey: string;
  relationType: EvidenceRelationType;
  factStatus: RepositoryFactStatus;
  directionFromSeed: EvidenceDirection;
  resolutionStatus: string | null;
  resolutionReason: string | null;
  hopDistance: number;
  symbolEdgeId: string | null;
  moduleEdgeId: string | null;
}

export interface BuiltEvidenceProvenance {
  provenanceKey: string;
  evidenceItemKey: string;
  symptomId: string;
  localizationId: string | null;
  role: EvidenceProvenanceRole;
  attributionCertainty: SymptomAttributionCertainty;
  hopDistance: number;
}

export interface InvestigationEvidenceBuildResult {
  investigationId: string;
  indexId: string;
  generationId: string;
  generation: number;
  evidenceStatus: InvestigationEvidenceStatus;
  evidenceTruncated: boolean;
  evidenceExhaustedBudgets: EvidenceExhaustedBudget[];
  evidenceBuildDigest: string;
  items: BuiltEvidenceItem[];
  edges: BuiltEvidenceEdge[];
  provenance: BuiltEvidenceProvenance[];
  stats: EvidenceBudgetStats;
}

export interface BuildEvidenceOptions {
  budgets?: Partial<EvidenceBudgets>;
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new EvidenceCancelledError();
  }
}

export async function buildInvestigationEvidence(
  input: BuildInvestigationEvidenceInput,
  lookup: EvidenceLookupPort,
  options: BuildEvidenceOptions = {},
): Promise<InvestigationEvidenceBuildResult> {
  const budgets: EvidenceBudgets = {
    ...DEFAULT_EVIDENCE_BUDGETS,
    ...options.budgets,
  };
  const tracker = new EvidenceBudgetTracker(budgets);

  const scope: PinnedEvidenceScope = await lookup.verifyOwnershipAndScope(
    {
      investigationId: input.investigationId,
      repositoryId: input.repositoryId,
      revisionId: input.revisionId,
      indexId: input.indexId,
      generationId: input.generationId,
      generation: input.generation,
      ...(input.claimToken !== undefined ? { claimToken: input.claimToken } : {}),
      symptomIds: input.symptoms.map((s) => s.id),
      localizationIds: input.localizations.map((l) => l.localizationId),
    },
    tracker,
    options.signal,
  );

  const evidenceBuildDigest = computeCanonicalEvidenceBuildDigest({
    effectiveVersionHash: scope.effectiveVersionHash,
    analyzerVersion: scope.analyzerVersion,
    config: { ...budgets },
    localizations: input.localizations.map((l) => ({
      localizationKey: l.localizationKey,
      score: l.score,
      certainty: l.certainty,
    })),
  });

  if (input.localizations.length === 0) {
    return {
      investigationId: scope.investigationId,
      indexId: scope.indexId,
      generationId: scope.generationId,
      generation: scope.generation,
      evidenceStatus: 'EMPTY',
      evidenceTruncated: false,
      evidenceExhaustedBudgets: [],
      evidenceBuildDigest,
      items: [],
      edges: [],
      provenance: [],
      stats: tracker.getStats(),
    };
  }

  const sortedSeeds = sortEvidenceSeedsDeterministically(input.localizations);
  const admittedSeeds = sortedSeeds.slice(0, budgets.maxSeeds);
  if (sortedSeeds.length > budgets.maxSeeds) {
    tracker.markExhausted('MAX_SEEDS_CAP');
  }

  interface TraversalOrigin {
    symptomId: string;
    localizationId: string | null;
    attributionCertainty: SymptomAttributionCertainty;
    seedScore: number;
  }

  const itemsByKey = new Map<string, BuiltEvidenceItem>();
  const edgesByKey = new Map<string, BuiltEvidenceEdge>();
  const provenanceByKey = new Map<string, BuiltEvidenceProvenance>();
  const symbolCache = new Map<string, EvidenceSymbolRecord>();
  const includedFileSet = new Set<string>();
  const minSymbolHop = new Map<string, number>();
  const minFileHop = new Map<string, number>();
  const symbolOriginsById = new Map<string, Map<string, TraversalOrigin>>();
  const fileOriginsByPath = new Map<string, Map<string, TraversalOrigin>>();
  // Per-file unique canonical module-edge counter (deduplicated edges do not consume cap twice)
  const moduleEdgeCountByFile = new Map<string, number>();
  const outcomeFetchedFiles = new Set<string>();

  function recordOrigin(
    registry: Map<string, Map<string, TraversalOrigin>>,
    nodeId: string,
    origin: TraversalOrigin,
  ): void {
    let map = registry.get(nodeId);
    if (!map) {
      map = new Map<string, TraversalOrigin>();
      registry.set(nodeId, map);
    }
    const key = `${origin.symptomId}::${origin.localizationId ?? ''}`;
    const existing = map.get(key);
    if (existing) {
      existing.attributionCertainty = pickStrongerAttributionCertainty(
        existing.attributionCertainty,
        origin.attributionCertainty,
      );
      existing.seedScore = Math.max(existing.seedScore, origin.seedScore);
      return;
    }
    map.set(key, { ...origin });
  }

  function upsertItem(item: BuiltEvidenceItem): boolean {
    const existing = itemsByKey.get(item.evidenceKey);
    if (existing) {
      existing.factStatus = mergeRepositoryFactStatus(existing.factStatus, item.factStatus);
      existing.attributionSummary = pickStrongerAttributionCertainty(
        existing.attributionSummary,
        item.attributionSummary,
      );
      existing.hopDistance = Math.min(existing.hopDistance, item.hopDistance);
      existing.relevanceScore = Math.max(existing.relevanceScore, item.relevanceScore);
      return true;
    }
    if (!tracker.canAddItem()) {
      return false;
    }
    itemsByKey.set(item.evidenceKey, item);
    tracker.recordAddedItem();
    return true;
  }

  /**
   * Returns 'added' for newly admitted canonical edges, 'duplicate' when edgeKey already exists,
   * or 'cap_exhausted' when MAX_EVIDENCE_EDGES is reached.
   */
  function upsertEdge(edge: BuiltEvidenceEdge): 'added' | 'duplicate' | 'cap_exhausted' {
    if (edgesByKey.has(edge.edgeKey)) {
      return 'duplicate';
    }
    if (!tracker.canAddEdge()) {
      return 'cap_exhausted';
    }
    edgesByKey.set(edge.edgeKey, edge);
    tracker.recordAddedEdge();
    return 'added';
  }

  function upsertProvenance(prov: BuiltEvidenceProvenance): void {
    const existing = provenanceByKey.get(prov.provenanceKey);
    if (existing) {
      existing.attributionCertainty = pickStrongerAttributionCertainty(
        existing.attributionCertainty,
        prov.attributionCertainty,
      );
      existing.hopDistance = Math.min(existing.hopDistance, prov.hopDistance);
      return;
    }
    if (!tracker.canAddProvenance()) {
      return;
    }
    provenanceByKey.set(prov.provenanceKey, prov);
    tracker.recordAddedProvenance();
  }

  async function ensureIncludedFiles(paths: readonly string[]): Promise<boolean> {
    const missing = [...new Set(paths)].filter((p) => !includedFileSet.has(p)).sort();
    if (missing.length === 0) return true;
    throwIfAborted(options.signal);
    const res = await tracker.runBudgetedQuery(() =>
      lookup.findIncludedFilesByPaths(scope, missing, options.signal),
    );
    if (!res.ok) return false;
    for (const p of res.value) {
      includedFileSet.add(p);
    }
    return true;
  }

  async function ensureSymbols(symbolIds: readonly string[]): Promise<boolean> {
    const missing = [...new Set(symbolIds)].filter((id) => !symbolCache.has(id)).sort();
    if (missing.length === 0) return true;
    throwIfAborted(options.signal);
    const res = await tracker.runBudgetedQuery(() =>
      lookup.findSymbolsByIds(scope, missing, options.signal),
    );
    if (!res.ok) return false;
    for (const sym of res.value) {
      symbolCache.set(sym.symbolId, sym);
    }
    return true;
  }

  // Hydrate seed files and symbols
  const seedFilePaths = admittedSeeds.map((s) => s.filePath);
  const seedSymbolIds = admittedSeeds
    .map((s) => s.symbolId)
    .filter((id): id is string => id !== null);

  const filesOk = await ensureIncludedFiles(seedFilePaths);
  const symsOk = filesOk ? await ensureSymbols(seedSymbolIds) : false;

  if (filesOk) {
    for (const p of seedFilePaths) {
      if (!includedFileSet.has(p)) {
        throw new EvidenceIntegrityError(
          'EXCLUDED_CANONICAL_FILE',
          `Seed file ${p} is missing or excluded in pinned inventory ${scope.inventoryId}`,
        );
      }
    }
  }
  if (symsOk) {
    for (const id of seedSymbolIds) {
      if (!symbolCache.has(id)) {
        throw new EvidenceIntegrityError(
          'MISSING_CANONICAL_SYMBOL',
          `Seed symbol ${id} is missing in pinned generation (${scope.indexId}, ${scope.generation})`,
        );
      }
    }
  }

  const hop0Queue = new RoundRobinTaskQueue();
  const hop1Queue = new RoundRobinTaskQueue();
  const queuedFilesForOutcome = new Set<string>();

  if (filesOk && symsOk) {
    for (const seed of admittedSeeds) {
      const seedAttr = seedCertaintyToAttribution(seed.certainty);
      const fileItemKey = computeEvidenceItemKey({
        investigationId: scope.investigationId,
        itemKind: 'FILE',
        filePath: seed.filePath,
      });

      if (seed.symbolId !== null) {
        const sym = symbolCache.get(seed.symbolId)!;
        const symItemKey = computeEvidenceItemKey({
          investigationId: scope.investigationId,
          itemKind: 'SYMBOL',
          symbolId: sym.symbolId,
        });
        const addedSym = upsertItem({
          evidenceKey: symItemKey,
          itemKind: 'SYMBOL',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: seedAttr,
          hopDistance: 0,
          relevanceScore: computeEvidenceRelevanceScore({
            attributionCertainty: seedAttr,
            hopDistance: 0,
            seedScore: seed.score,
          }),
          label: sym.fullyQualifiedName ?? sym.name,
          filePath: sym.filePath,
          externalPackage: null,
          symbolId: sym.symbolId,
          diagnosticId: null,
          fileOutcomeId: null,
        });
        if (!addedSym) break;

        upsertProvenance({
          provenanceKey: computeEvidenceProvenanceKey({
            investigationId: scope.investigationId,
            evidenceItemKey: symItemKey,
            symptomId: seed.symptomId,
            localizationId: seed.localizationId,
            role: 'LOCALIZATION_SEED',
          }),
          evidenceItemKey: symItemKey,
          symptomId: seed.symptomId,
          localizationId: seed.localizationId,
          role: 'LOCALIZATION_SEED',
          attributionCertainty: seedAttr,
          hopDistance: 0,
        });

        // Enclosing file context item + CONTAINED_IN_FILE edge
        if (
          upsertItem({
            evidenceKey: fileItemKey,
            itemKind: 'FILE',
            factStatus: 'VERIFIED_PRESENT',
            attributionSummary: 'CONTEXT_ONLY',
            hopDistance: 0,
            relevanceScore: computeEvidenceRelevanceScore({
              attributionCertainty: 'CONTEXT_ONLY',
              hopDistance: 0,
              seedScore: seed.score,
            }),
            label: sym.filePath,
            filePath: sym.filePath,
            externalPackage: null,
            symbolId: null,
            diagnosticId: null,
            fileOutcomeId: null,
          })
        ) {
          const edgeRes = upsertEdge({
            edgeKey: computeEvidenceEdgeKey({
              investigationId: scope.investigationId,
              sourceItemKey: symItemKey,
              targetItemKey: fileItemKey,
              relationType: 'CONTAINED_IN_FILE',
              canonicalEdgeRef: `${symItemKey}->${fileItemKey}`,
            }),
            sourceItemKey: symItemKey,
            targetItemKey: fileItemKey,
            relationType: 'CONTAINED_IN_FILE',
            factStatus: 'VERIFIED_PRESENT',
            directionFromSeed: 'CONTEXT',
            resolutionStatus: null,
            resolutionReason: null,
            hopDistance: 0,
            symbolEdgeId: null,
            moduleEdgeId: null,
          });
          if (edgeRes !== 'cap_exhausted') {
            queuedFilesForOutcome.add(sym.filePath);
            recordOrigin(fileOriginsByPath, sym.filePath, {
              symptomId: seed.symptomId,
              localizationId: seed.localizationId,
              attributionCertainty: 'CONTEXT_ONLY',
              seedScore: seed.score,
            });
          }
        }

        recordOrigin(symbolOriginsById, sym.symbolId, {
          symptomId: seed.symptomId,
          localizationId: seed.localizationId,
          attributionCertainty:
            seed.certainty === 'EXACT' ? 'TRAVERSAL_FROM_EXACT' : 'TRAVERSAL_FROM_AMBIGUOUS',
          seedScore: seed.score,
        });

        const prevHop = minSymbolHop.get(sym.symbolId);
        if (prevHop === undefined || prevHop > 0) {
          minSymbolHop.set(sym.symbolId, 0);
          const seedOrigin = seed.certainty === 'EXACT' ? 'EXACT' : 'AMBIGUOUS';
          const outKinds = getAllowedSymbolEdgeKinds({
            hop: 0,
            seedOrigin,
            direction: 'OUTGOING',
          });
          if (outKinds.length > 0) {
            hop0Queue.enqueue({
              kind: 'SYMBOL_EDGE',
              hop: 0,
              symbolId: sym.symbolId,
              itemKey: symItemKey,
              direction: 'OUTGOING',
              allowedEdgeKinds: outKinds,
              seedOrigin,
              remainingCap: seedOrigin === 'AMBIGUOUS' ? budgets.maxAmbiguousSeedEdges : null,
              cursor: null,
              symptomId: seed.symptomId,
              localizationId: seed.localizationId,
              seedScore: seed.score,
            });
          }
          const inKinds = getAllowedSymbolEdgeKinds({
            hop: 0,
            seedOrigin,
            direction: 'INCOMING',
          });
          if (inKinds.length > 0) {
            hop0Queue.enqueue({
              kind: 'SYMBOL_EDGE',
              hop: 0,
              symbolId: sym.symbolId,
              itemKey: symItemKey,
              direction: 'INCOMING',
              allowedEdgeKinds: inKinds,
              seedOrigin,
              remainingCap: null,
              cursor: null,
              symptomId: seed.symptomId,
              localizationId: seed.localizationId,
              seedScore: seed.score,
            });
          }
        }
      } else {
        // FILE_ONLY seed
        const addedFile = upsertItem({
          evidenceKey: fileItemKey,
          itemKind: 'FILE',
          factStatus: 'VERIFIED_PRESENT',
          attributionSummary: seedAttr,
          hopDistance: 0,
          relevanceScore: computeEvidenceRelevanceScore({
            attributionCertainty: seedAttr,
            hopDistance: 0,
            seedScore: seed.score,
          }),
          label: seed.filePath,
          filePath: seed.filePath,
          externalPackage: null,
          symbolId: null,
          diagnosticId: null,
          fileOutcomeId: null,
        });
        if (!addedFile) break;

        upsertProvenance({
          provenanceKey: computeEvidenceProvenanceKey({
            investigationId: scope.investigationId,
            evidenceItemKey: fileItemKey,
            symptomId: seed.symptomId,
            localizationId: seed.localizationId,
            role: 'LOCALIZATION_SEED',
          }),
          evidenceItemKey: fileItemKey,
          symptomId: seed.symptomId,
          localizationId: seed.localizationId,
          role: 'LOCALIZATION_SEED',
          attributionCertainty: seedAttr,
          hopDistance: 0,
        });

        queuedFilesForOutcome.add(seed.filePath);
        recordOrigin(fileOriginsByPath, seed.filePath, {
          symptomId: seed.symptomId,
          localizationId: seed.localizationId,
          attributionCertainty: 'TRAVERSAL_FROM_EXACT',
          seedScore: seed.score,
        });

        if (minFileHop.get(seed.filePath) === undefined) {
          minFileHop.set(seed.filePath, 0);
          hop0Queue.enqueue({
            kind: 'MODULE_EDGE',
            hop: 0,
            filePath: seed.filePath,
            itemKey: fileItemKey,
            direction: 'OUTGOING',
            cursor: null,
            attributionCertainty: 'TRAVERSAL_FROM_EXACT',
            symptomId: seed.symptomId,
            localizationId: seed.localizationId,
            seedScore: seed.score,
          });
          hop0Queue.enqueue({
            kind: 'MODULE_EDGE',
            hop: 0,
            filePath: seed.filePath,
            itemKey: fileItemKey,
            direction: 'INCOMING',
            cursor: null,
            attributionCertainty: 'TRAVERSAL_FROM_EXACT',
            symptomId: seed.symptomId,
            localizationId: seed.localizationId,
            seedScore: seed.score,
          });
          hop0Queue.enqueue({
            kind: 'DIAGNOSTIC',
            hop: 0,
            filePath: seed.filePath,
            itemKey: fileItemKey,
            remainingCap: budgets.maxDiagnosticsPerFile,
            cursor: null,
            symptomId: seed.symptomId,
            localizationId: seed.localizationId,
            seedScore: seed.score,
          });
        }
      }
    }
  }

  async function hydrateFileOutcomesBatch(filePaths: readonly string[]): Promise<void> {
    const pending = [...new Set(filePaths)].filter((p) => !outcomeFetchedFiles.has(p)).sort();
    if (
      pending.length === 0 ||
      !tracker.hasRemainingRoundTrips() ||
      tracker.remainingItems() <= 0 ||
      tracker.remainingEdges() <= 0
    ) {
      return;
    }
    throwIfAborted(options.signal);
    const res = await tracker.runBudgetedQuery(() =>
      lookup.findFileOutcomesByPaths(scope, pending, options.signal),
    );
    if (!res.ok) return;
    for (const p of pending) outcomeFetchedFiles.add(p);

    for (const outcome of res.value) {
      const fileItemKey = computeEvidenceItemKey({
        investigationId: scope.investigationId,
        itemKind: 'FILE',
        filePath: outcome.path,
      });
      if (!itemsByKey.has(fileItemKey)) continue;
      const outcomeItemKey = computeEvidenceItemKey({
        investigationId: scope.investigationId,
        itemKind: 'FILE_OUTCOME',
        fileOutcomeId: outcome.id,
      });
      const factStatus: RepositoryFactStatus =
        outcome.status === 'ABORTED' || outcome.status === 'FAILED_BLOB'
          ? 'PARTIAL_ANALYSIS'
          : 'VERIFIED_PRESENT';
      if (
        !upsertItem({
          evidenceKey: outcomeItemKey,
          itemKind: 'FILE_OUTCOME',
          factStatus,
          attributionSummary: 'CONTEXT_ONLY',
          hopDistance: minFileHop.get(outcome.path) ?? 0,
          relevanceScore: computeEvidenceRelevanceScore({
            attributionCertainty: 'CONTEXT_ONLY',
            hopDistance: minFileHop.get(outcome.path) ?? 0,
          }),
          label: `${outcome.path} (${outcome.status})`,
          filePath: outcome.path,
          externalPackage: null,
          symbolId: null,
          diagnosticId: null,
          fileOutcomeId: outcome.id,
        })
      ) {
        break;
      }
      const edgeRes = upsertEdge({
        edgeKey: computeEvidenceEdgeKey({
          investigationId: scope.investigationId,
          sourceItemKey: fileItemKey,
          targetItemKey: outcomeItemKey,
          relationType: 'HAS_FILE_OUTCOME',
          canonicalEdgeRef: `${fileItemKey}->${outcomeItemKey}`,
        }),
        sourceItemKey: fileItemKey,
        targetItemKey: outcomeItemKey,
        relationType: 'HAS_FILE_OUTCOME',
        factStatus,
        directionFromSeed: 'CONTEXT',
        resolutionStatus: null,
        resolutionReason: null,
        hopDistance: minFileHop.get(outcome.path) ?? 0,
        symbolEdgeId: null,
        moduleEdgeId: null,
      });
      if (edgeRes === 'cap_exhausted') {
        break;
      }
      const fileOrigins = fileOriginsByPath.get(outcome.path);
      if (fileOrigins) {
        for (const origin of fileOrigins.values()) {
          upsertProvenance({
            provenanceKey: computeEvidenceProvenanceKey({
              investigationId: scope.investigationId,
              evidenceItemKey: outcomeItemKey,
              symptomId: origin.symptomId,
              localizationId: origin.localizationId,
              role: 'OUTCOME_CONTEXT',
            }),
            evidenceItemKey: outcomeItemKey,
            symptomId: origin.symptomId,
            localizationId: origin.localizationId,
            role: 'OUTCOME_CONTEXT',
            attributionCertainty: 'CONTEXT_ONLY',
            hopDistance: minFileHop.get(outcome.path) ?? 0,
          });
        }
      }
    }
  }

  async function processQueue(
    queue: RoundRobinTaskQueue,
    nextQueue: RoundRobinTaskQueue | null,
  ): Promise<void> {
    while (queue.length > 0) {
      throwIfAborted(options.signal);
      if (!tracker.hasRemainingRoundTrips()) {
        tracker.markExhausted('MAX_EVIDENCE_DB_ROUND_TRIPS');
        break;
      }
      if (tracker.remainingItems() <= 0) {
        tracker.markExhausted('MAX_EVIDENCE_ITEMS');
        break;
      }
      if (tracker.remainingEdges() <= 0) {
        tracker.markExhausted('MAX_EVIDENCE_EDGES');
        break;
      }

      const task = queue.pop()!;
      const hopDist = task.hop + 1;

      if (task.kind === 'SYMBOL_EDGE') {
        const capBound =
          task.remainingCap !== null ? task.remainingCap : budgets.maxEdgesPerHopBatch;
        const pageLimit = Math.min(
          budgets.quantumPageSize,
          budgets.maxEdgesPerHopBatch,
          capBound,
          tracker.remainingEdges(),
        );
        if (pageLimit <= 0) {
          if (
            task.seedOrigin === 'AMBIGUOUS' &&
            task.remainingCap !== null &&
            task.remainingCap <= 0
          ) {
            tracker.markExhausted('MAX_AMBIGUOUS_SEED_EDGES');
          }
          continue;
        }

        const pageRes = await tracker.runBudgetedQuery(() =>
          lookup.findSymbolEdgesPage(
            scope,
            {
              direction: task.direction,
              symbolId: task.symbolId,
              allowedEdgeKinds: task.allowedEdgeKinds,
              limit: pageLimit,
              cursor: task.cursor,
            },
            options.signal,
          ),
        );
        if (!pageRes.ok) break;

        const { items: rows, hasMore } = pageRes.value;
        if (rows.length === 0) continue;

        // Hydrate referenced internal symbols and files for this page
        const peerSymbolIds: string[] = [];
        const peerFilePaths: string[] = [];
        for (const r of rows) {
          const peerSym = task.direction === 'OUTGOING' ? r.targetSymbolId : r.sourceSymbolId;
          const peerFile = task.direction === 'OUTGOING' ? r.targetFilePath : r.sourceFilePath;
          if (peerSym) peerSymbolIds.push(peerSym);
          if (peerFile) peerFilePaths.push(peerFile);
        }

        if (!(await ensureIncludedFiles(peerFilePaths))) break;
        if (!(await ensureSymbols(peerSymbolIds))) break;

        const peerAttr: SymptomAttributionCertainty =
          task.seedOrigin === 'EXACT' ? 'TRAVERSAL_FROM_EXACT' : 'TRAVERSAL_FROM_AMBIGUOUS';

        let admittedNewEdges = 0;
        let lastAdmittedCursor = task.cursor;
        let globalStopped = false;
        const sourceOrigins = [
          ...(symbolOriginsById.get(task.symbolId)?.values() ?? [
            {
              symptomId: task.symptomId,
              localizationId: task.localizationId,
              attributionCertainty: peerAttr,
              seedScore: task.seedScore,
            },
          ]),
        ];

        for (const edge of rows) {
          const peerSymId =
            task.direction === 'OUTGOING' ? edge.targetSymbolId : edge.sourceSymbolId;
          const peerFilePath =
            task.direction === 'OUTGOING' ? edge.targetFilePath : edge.sourceFilePath;

          let targetItemKey: string;
          let targetFactStatus: RepositoryFactStatus;

          if (edge.resolutionStatus === 'RESOLVED_INTERNAL') {
            if (!peerSymId || !symbolCache.has(peerSymId)) {
              throw new EvidenceIntegrityError(
                'MISSING_CANONICAL_SYMBOL',
                `RESOLVED_INTERNAL edge ${edge.edgeId} references missing symbol ${peerSymId ?? 'null'}`,
              );
            }
            const peerSym = symbolCache.get(peerSymId)!;
            if (!includedFileSet.has(peerSym.filePath)) {
              throw new EvidenceIntegrityError(
                'EXCLUDED_CANONICAL_FILE',
                `RESOLVED_INTERNAL edge ${edge.edgeId} targets excluded file ${peerSym.filePath}`,
              );
            }
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'SYMBOL',
              symbolId: peerSym.symbolId,
            });
            targetFactStatus = 'VERIFIED_PRESENT';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'SYMBOL',
                factStatus: targetFactStatus,
                attributionSummary: peerAttr,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: peerAttr,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: peerSym.fullyQualifiedName ?? peerSym.name,
                filePath: peerSym.filePath,
                externalPackage: null,
                symbolId: peerSym.symbolId,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
            queuedFilesForOutcome.add(peerSym.filePath);
          } else if (edge.externalPackage) {
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'EXTERNAL_PACKAGE',
              externalPackage: edge.externalPackage,
            });
            targetFactStatus = 'EXTERNAL_TARGET';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'EXTERNAL_PACKAGE',
                factStatus: targetFactStatus,
                attributionSummary: peerAttr,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: peerAttr,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: edge.externalPackage,
                filePath: null,
                externalPackage: edge.externalPackage,
                symbolId: null,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
          } else {
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'UNRESOLVED_TARGET',
              edgeSourceKind: 'SYMBOL_EDGE',
              canonicalEdgeId: edge.edgeId,
            });
            targetFactStatus = 'UNRESOLVED_TARGET';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'UNRESOLVED_TARGET',
                factStatus: targetFactStatus,
                attributionSummary: peerAttr,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: peerAttr,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: edge.rawName,
                filePath: peerFilePath,
                externalPackage: null,
                symbolId: null,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
          }

          const sourceItemKey = task.direction === 'OUTGOING' ? task.itemKey : targetItemKey;
          const destItemKey = task.direction === 'OUTGOING' ? targetItemKey : task.itemKey;

          const edgeRes = upsertEdge({
            edgeKey: computeEvidenceEdgeKey({
              investigationId: scope.investigationId,
              sourceItemKey,
              targetItemKey: destItemKey,
              relationType: edge.edgeKind,
              canonicalEdgeRef: edge.edgeId,
            }),
            sourceItemKey,
            targetItemKey: destItemKey,
            relationType: edge.edgeKind,
            factStatus: targetFactStatus,
            directionFromSeed: task.direction,
            resolutionStatus: edge.resolutionStatus,
            resolutionReason: edge.resolutionReason,
            hopDistance: hopDist,
            symbolEdgeId: edge.edgeId,
            moduleEdgeId: null,
          });
          if (edgeRes === 'cap_exhausted') {
            globalStopped = true;
            break;
          }

          for (const origin of sourceOrigins) {
            upsertProvenance({
              provenanceKey: computeEvidenceProvenanceKey({
                investigationId: scope.investigationId,
                evidenceItemKey: targetItemKey,
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                role: 'GRAPH_NEIGHBOR',
              }),
              evidenceItemKey: targetItemKey,
              symptomId: origin.symptomId,
              localizationId: origin.localizationId,
              role: 'GRAPH_NEIGHBOR',
              attributionCertainty: peerAttr,
              hopDistance: hopDist,
            });
            if (edge.resolutionStatus === 'RESOLVED_INTERNAL' && peerSymId) {
              const peerSym = symbolCache.get(peerSymId)!;
              recordOrigin(fileOriginsByPath, peerSym.filePath, {
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                attributionCertainty: 'CONTEXT_ONLY',
                seedScore: origin.seedScore,
              });
            }
          }

          if (edgeRes === 'added') {
            admittedNewEdges += 1;
          }
          lastAdmittedCursor = {
            sourceFilePath: edge.sourceFilePath,
            startLine: edge.startLine,
            startColumn: edge.startColumn,
            edgeId: edge.edgeId,
          };

          // Only RESOLVED_INTERNAL from EXACT seeds advances to Hop 1
          if (
            nextQueue !== null &&
            task.seedOrigin === 'EXACT' &&
            edge.resolutionStatus === 'RESOLVED_INTERNAL' &&
            peerSymId
          ) {
            for (const origin of sourceOrigins) {
              recordOrigin(symbolOriginsById, peerSymId, {
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                attributionCertainty: 'TRAVERSAL_FROM_EXACT',
                seedScore: origin.seedScore,
              });
            }
            const existingHop = minSymbolHop.get(peerSymId);
            if (existingHop === undefined || existingHop > hopDist) {
              minSymbolHop.set(peerSymId, hopDist);
              nextQueue.enqueue({
                kind: 'SYMBOL_EDGE',
                hop: 1,
                symbolId: peerSymId,
                itemKey: targetItemKey,
                direction: 'OUTGOING',
                allowedEdgeKinds: getAllowedSymbolEdgeKinds({
                  hop: 1,
                  seedOrigin: 'EXACT',
                  direction: 'OUTGOING',
                }),
                seedOrigin: 'EXACT',
                remainingCap: null,
                cursor: null,
                symptomId: task.symptomId,
                localizationId: task.localizationId,
                seedScore: task.seedScore,
              });
              nextQueue.enqueue({
                kind: 'SYMBOL_EDGE',
                hop: 1,
                symbolId: peerSymId,
                itemKey: targetItemKey,
                direction: 'INCOMING',
                allowedEdgeKinds: getAllowedSymbolEdgeKinds({
                  hop: 1,
                  seedOrigin: 'EXACT',
                  direction: 'INCOMING',
                }),
                seedOrigin: 'EXACT',
                remainingCap: null,
                cursor: null,
                symptomId: task.symptomId,
                localizationId: task.localizationId,
                seedScore: task.seedScore,
              });
            }
          }
        }

        if (globalStopped) {
          task.cursor = lastAdmittedCursor;
          break;
        }

        const nextRemainingCap =
          task.remainingCap !== null ? task.remainingCap - admittedNewEdges : null;
        if (hasMore) {
          if (nextRemainingCap !== null && nextRemainingCap <= 0) {
            tracker.markExhausted('MAX_AMBIGUOUS_SEED_EDGES');
          } else {
            task.remainingCap = nextRemainingCap;
            task.cursor = lastAdmittedCursor;
            queue.enqueue(task);
          }
        }
      } else if (task.kind === 'MODULE_EDGE') {
        const usedForFile = moduleEdgeCountByFile.get(task.filePath) ?? 0;
        const remainingForFile = budgets.maxModuleEdgesPerFile - usedForFile;
        if (remainingForFile <= 0) {
          tracker.markExhausted('MAX_MODULE_EDGES_PER_FILE');
          continue;
        }

        const pageLimit = Math.min(
          budgets.quantumPageSize,
          remainingForFile,
          tracker.remainingEdges(),
        );
        if (pageLimit <= 0) continue;

        const pageRes = await tracker.runBudgetedQuery(() =>
          lookup.findModuleEdgesPage(
            scope,
            {
              direction: task.direction,
              filePath: task.filePath,
              limit: pageLimit,
              cursor: task.cursor,
            },
            options.signal,
          ),
        );
        if (!pageRes.ok) break;

        const { items: rows, hasMore } = pageRes.value;
        if (rows.length === 0) continue;

        const peerFiles = rows
          .map((r) => (task.direction === 'OUTGOING' ? r.resolvedTargetPath : r.sourcePath))
          .filter((p): p is string => p !== null);
        if (!(await ensureIncludedFiles(peerFiles))) break;

        let lastAdmittedCursor = task.cursor;
        let globalStopped = false;
        const fileOrigins = [
          ...(fileOriginsByPath.get(task.filePath)?.values() ?? [
            {
              symptomId: task.symptomId,
              localizationId: task.localizationId,
              attributionCertainty: task.attributionCertainty,
              seedScore: task.seedScore,
            },
          ]),
        ];

        for (const modEdge of rows) {
          if ((moduleEdgeCountByFile.get(task.filePath) ?? 0) >= budgets.maxModuleEdgesPerFile) {
            tracker.markExhausted('MAX_MODULE_EDGES_PER_FILE');
            break;
          }

          const peerPath =
            task.direction === 'OUTGOING' ? modEdge.resolvedTargetPath : modEdge.sourcePath;
          let targetItemKey: string;
          let targetFactStatus: RepositoryFactStatus;

          if (modEdge.resolutionStatus === 'RESOLVED_INTERNAL') {
            if (!peerPath || !includedFileSet.has(peerPath)) {
              throw new EvidenceIntegrityError(
                'EXCLUDED_CANONICAL_FILE',
                `RESOLVED_INTERNAL module edge ${modEdge.id} references missing/excluded file ${peerPath ?? 'null'}`,
              );
            }
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'FILE',
              filePath: peerPath,
            });
            targetFactStatus = 'VERIFIED_PRESENT';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'FILE',
                factStatus: targetFactStatus,
                attributionSummary: task.attributionCertainty,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: task.attributionCertainty,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: peerPath,
                filePath: peerPath,
                externalPackage: null,
                symbolId: null,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
            queuedFilesForOutcome.add(peerPath);
          } else if (modEdge.resolutionStatus === 'EXTERNAL_PACKAGE' && modEdge.rawSpecifier) {
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'EXTERNAL_PACKAGE',
              externalPackage: modEdge.rawSpecifier,
            });
            targetFactStatus = 'EXTERNAL_TARGET';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'EXTERNAL_PACKAGE',
                factStatus: targetFactStatus,
                attributionSummary: task.attributionCertainty,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: task.attributionCertainty,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: modEdge.rawSpecifier,
                filePath: null,
                externalPackage: modEdge.rawSpecifier,
                symbolId: null,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
          } else {
            targetItemKey = computeEvidenceItemKey({
              investigationId: scope.investigationId,
              itemKind: 'UNRESOLVED_TARGET',
              edgeSourceKind: 'MODULE_EDGE',
              canonicalEdgeId: modEdge.id,
            });
            targetFactStatus = 'UNRESOLVED_TARGET';
            if (
              !upsertItem({
                evidenceKey: targetItemKey,
                itemKind: 'UNRESOLVED_TARGET',
                factStatus: targetFactStatus,
                attributionSummary: task.attributionCertainty,
                hopDistance: hopDist,
                relevanceScore: computeEvidenceRelevanceScore({
                  attributionCertainty: task.attributionCertainty,
                  hopDistance: hopDist,
                  seedScore: task.seedScore,
                }),
                label: modEdge.rawSpecifier ?? modEdge.edgeKind,
                filePath: modEdge.sourcePath,
                externalPackage: null,
                symbolId: null,
                diagnosticId: null,
                fileOutcomeId: null,
              })
            ) {
              globalStopped = true;
              break;
            }
          }

          const sourceItemKey = task.direction === 'OUTGOING' ? task.itemKey : targetItemKey;
          const destItemKey = task.direction === 'OUTGOING' ? targetItemKey : task.itemKey;

          const edgeRes = upsertEdge({
            edgeKey: computeEvidenceEdgeKey({
              investigationId: scope.investigationId,
              sourceItemKey,
              targetItemKey: destItemKey,
              relationType: 'MODULE_DEPENDENCY',
              canonicalEdgeRef: modEdge.id,
            }),
            sourceItemKey,
            targetItemKey: destItemKey,
            relationType: 'MODULE_DEPENDENCY',
            factStatus: targetFactStatus,
            directionFromSeed: task.direction,
            resolutionStatus: modEdge.resolutionStatus,
            resolutionReason: null,
            hopDistance: hopDist,
            symbolEdgeId: null,
            moduleEdgeId: modEdge.id,
          });
          if (edgeRes === 'cap_exhausted') {
            globalStopped = true;
            break;
          }

          for (const origin of fileOrigins) {
            upsertProvenance({
              provenanceKey: computeEvidenceProvenanceKey({
                investigationId: scope.investigationId,
                evidenceItemKey: targetItemKey,
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                role: 'MODULE_DEPENDENCY',
              }),
              evidenceItemKey: targetItemKey,
              symptomId: origin.symptomId,
              localizationId: origin.localizationId,
              role: 'MODULE_DEPENDENCY',
              attributionCertainty: task.attributionCertainty,
              hopDistance: hopDist,
            });
          }

          if (edgeRes === 'added') {
            moduleEdgeCountByFile.set(
              task.filePath,
              (moduleEdgeCountByFile.get(task.filePath) ?? 0) + 1,
            );
          }
          lastAdmittedCursor = {
            sourcePath: modEdge.sourcePath,
            startLine: modEdge.startLine,
            startColumn: modEdge.startColumn,
            id: modEdge.id,
          };

          if (nextQueue !== null && modEdge.resolutionStatus === 'RESOLVED_INTERNAL' && peerPath) {
            for (const origin of fileOrigins) {
              recordOrigin(fileOriginsByPath, peerPath, {
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                attributionCertainty: task.attributionCertainty,
                seedScore: origin.seedScore,
              });
            }
            const existingHop = minFileHop.get(peerPath);
            if (existingHop === undefined || existingHop > hopDist) {
              minFileHop.set(peerPath, hopDist);
              nextQueue.enqueue({
                kind: 'MODULE_EDGE',
                hop: 1,
                filePath: peerPath,
                itemKey: targetItemKey,
                direction: 'OUTGOING',
                cursor: null,
                attributionCertainty: task.attributionCertainty,
                symptomId: task.symptomId,
                localizationId: task.localizationId,
                seedScore: task.seedScore,
              });
              nextQueue.enqueue({
                kind: 'MODULE_EDGE',
                hop: 1,
                filePath: peerPath,
                itemKey: targetItemKey,
                direction: 'INCOMING',
                cursor: null,
                attributionCertainty: task.attributionCertainty,
                symptomId: task.symptomId,
                localizationId: task.localizationId,
                seedScore: task.seedScore,
              });
              nextQueue.enqueue({
                kind: 'DIAGNOSTIC',
                hop: 1,
                filePath: peerPath,
                itemKey: targetItemKey,
                remainingCap: budgets.maxDiagnosticsPerFile,
                cursor: null,
                symptomId: task.symptomId,
                localizationId: task.localizationId,
                seedScore: task.seedScore,
              });
            }
          }
        }

        if (globalStopped) {
          task.cursor = lastAdmittedCursor;
          break;
        }

        if (hasMore) {
          if ((moduleEdgeCountByFile.get(task.filePath) ?? 0) >= budgets.maxModuleEdgesPerFile) {
            tracker.markExhausted('MAX_MODULE_EDGES_PER_FILE');
          } else {
            task.cursor = lastAdmittedCursor;
            queue.enqueue(task);
          }
        }
      } else if (task.kind === 'DIAGNOSTIC') {
        const pageLimit = Math.min(
          budgets.quantumPageSize,
          task.remainingCap,
          tracker.remainingItems(),
          tracker.remainingEdges(),
        );
        if (pageLimit <= 0) {
          if (task.remainingCap <= 0) {
            tracker.markExhausted('MAX_DIAGNOSTICS_PER_FILE');
          }
          continue;
        }

        const pageRes = await tracker.runBudgetedQuery(() =>
          lookup.findDiagnosticsPage(
            scope,
            {
              filePath: task.filePath,
              limit: pageLimit,
              cursor: task.cursor,
            },
            options.signal,
          ),
        );
        if (!pageRes.ok) break;

        const { items: rows, hasMore } = pageRes.value;
        if (rows.length === 0) continue;

        let admittedNewDiags = 0;
        let lastAdmittedCursor = task.cursor;
        let globalStopped = false;
        const diagOrigins = [
          ...(fileOriginsByPath.get(task.filePath)?.values() ?? [
            {
              symptomId: task.symptomId,
              localizationId: task.localizationId,
              attributionCertainty: 'CONTEXT_ONLY' as const,
              seedScore: task.seedScore,
            },
          ]),
        ];

        for (const diag of rows) {
          const diagItemKey = computeEvidenceItemKey({
            investigationId: scope.investigationId,
            itemKind: 'DIAGNOSTIC',
            diagnosticId: diag.id,
          });
          if (
            !upsertItem({
              evidenceKey: diagItemKey,
              itemKind: 'DIAGNOSTIC',
              factStatus: 'VERIFIED_PRESENT',
              attributionSummary: 'CONTEXT_ONLY',
              hopDistance: task.hop,
              relevanceScore: computeEvidenceRelevanceScore({
                attributionCertainty: 'CONTEXT_ONLY',
                hopDistance: task.hop,
                seedScore: task.seedScore,
              }),
              label: `${diag.severity}: ${diag.code} - ${diag.message}`.slice(0, 240),
              filePath: diag.filePath,
              externalPackage: null,
              symbolId: null,
              diagnosticId: diag.id,
              fileOutcomeId: null,
            })
          ) {
            globalStopped = true;
            break;
          }

          const diagEdgeRes = upsertEdge({
            edgeKey: computeEvidenceEdgeKey({
              investigationId: scope.investigationId,
              sourceItemKey: task.itemKey,
              targetItemKey: diagItemKey,
              relationType: 'HAS_DIAGNOSTIC',
              canonicalEdgeRef: `${task.itemKey}->${diagItemKey}`,
            }),
            sourceItemKey: task.itemKey,
            targetItemKey: diagItemKey,
            relationType: 'HAS_DIAGNOSTIC',
            factStatus: 'VERIFIED_PRESENT',
            directionFromSeed: 'CONTEXT',
            resolutionStatus: null,
            resolutionReason: null,
            hopDistance: task.hop,
            symbolEdgeId: null,
            moduleEdgeId: null,
          });
          if (diagEdgeRes === 'cap_exhausted') {
            globalStopped = true;
            break;
          }

          for (const origin of diagOrigins) {
            upsertProvenance({
              provenanceKey: computeEvidenceProvenanceKey({
                investigationId: scope.investigationId,
                evidenceItemKey: diagItemKey,
                symptomId: origin.symptomId,
                localizationId: origin.localizationId,
                role: 'DIAGNOSTIC_CONTEXT',
              }),
              evidenceItemKey: diagItemKey,
              symptomId: origin.symptomId,
              localizationId: origin.localizationId,
              role: 'DIAGNOSTIC_CONTEXT',
              attributionCertainty: 'CONTEXT_ONLY',
              hopDistance: task.hop,
            });
          }

          if (diagEdgeRes === 'added') {
            admittedNewDiags += 1;
          }
          lastAdmittedCursor = {
            severity: diag.severity,
            startLine: diag.startLine,
            startColumn: diag.startColumn,
            id: diag.id,
          };
        }

        if (globalStopped) {
          task.cursor = lastAdmittedCursor;
          break;
        }

        const nextRemaining = task.remainingCap - admittedNewDiags;
        if (hasMore) {
          if (nextRemaining <= 0) {
            tracker.markExhausted('MAX_DIAGNOSTICS_PER_FILE');
          } else {
            task.remainingCap = nextRemaining;
            task.cursor = lastAdmittedCursor;
            queue.enqueue(task);
          }
        }
      }
    }
  }

  await processQueue(hop0Queue, hop1Queue);
  await processQueue(hop1Queue, null);
  await hydrateFileOutcomesBatch([...queuedFilesForOutcome]);

  const stats = tracker.getStats();
  const evidenceTruncated = stats.exhaustedBudgets.length > 0;
  const evidenceStatus: InvestigationEvidenceStatus =
    itemsByKey.size === 0
      ? evidenceTruncated
        ? 'PARTIAL'
        : 'EMPTY'
      : evidenceTruncated
        ? 'PARTIAL'
        : 'COMPLETE';

  const items = [...itemsByKey.values()].sort((a, b) => {
    if (a.hopDistance !== b.hopDistance) return a.hopDistance - b.hopDistance;
    if (a.relevanceScore !== b.relevanceScore) return b.relevanceScore - a.relevanceScore;
    return a.evidenceKey < b.evidenceKey ? -1 : a.evidenceKey > b.evidenceKey ? 1 : 0;
  });

  const edges = [...edgesByKey.values()].sort((a, b) => {
    if (a.hopDistance !== b.hopDistance) return a.hopDistance - b.hopDistance;
    return a.edgeKey < b.edgeKey ? -1 : a.edgeKey > b.edgeKey ? 1 : 0;
  });

  const provenance = [...provenanceByKey.values()].sort((a, b) =>
    a.provenanceKey < b.provenanceKey ? -1 : a.provenanceKey > b.provenanceKey ? 1 : 0,
  );

  return {
    investigationId: scope.investigationId,
    indexId: scope.indexId,
    generationId: scope.generationId,
    generation: scope.generation,
    evidenceStatus,
    evidenceTruncated,
    evidenceExhaustedBudgets: stats.exhaustedBudgets,
    evidenceBuildDigest,
    items,
    edges,
    provenance,
    stats,
  };
}
