import {
  computeInvestigationLocalizationKey,
  type LocalizationMatchKind,
  MAX_LOCALIZATIONS_PER_INVESTIGATION,
  MAX_LOCALIZATIONS_PER_SYMPTOM,
} from '@forgelens/contracts';
import {
  type AncestorSymbolRecord,
  type FileLineSymbolCursor,
  type IndexedFileRecord,
  type IndexedSymbolRecord,
  LocalizationCancelledError,
  type LocalizationLookupPort,
  type LocalizationOwnershipInput,
  type PinnedLocalizationScope,
  type SymbolNameCursor,
} from './prisma-localization-lookup.js';
import { selectEnclosingSymbols } from './span-selector.js';
import {
  DEFAULT_TOKEN_EXTRACTION_LIMITS,
  type ExtractedFileLineHint,
  type ExtractedPathToken,
  type ExtractedQualifiedName,
  type ExtractedSymbolName,
  extractSymptomTokens,
  type TokenExtractionLimits,
} from './token-extractor.js';

export type EvidenceType = 'FILE_LINE_HINT' | 'PATH_TOKEN' | 'QUALIFIED_NAME' | 'SYMBOL_NAME';

export type LocalizationOutcome = 'EXACT' | 'AMBIGUOUS' | 'FILE_ONLY' | 'UNLOCALIZED';

export type LocalizationCertainty = 'EXACT' | 'AMBIGUOUS' | 'FILE_ONLY';

export type LocalizationAmbiguityReason =
  | 'MULTIPLE_FILES_MATCH_SUFFIX'
  | 'MULTIPLE_SYMBOLS_MATCH_QUALIFIED_NAME'
  | 'MULTIPLE_SYMBOLS_MATCH_NAME'
  | 'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS'
  | 'RETRIEVAL_BUDGET_EXHAUSTED';

export interface LocalizationBudgets {
  perSuffixCap: number;
  perFileLineCap: number;
  perSymbolNameCap: number;
  quantumRows: number;
  maxDbRoundTrips: number;
  maxTotalRetrievedRows: number;
  maxAncestorDepth: number;
  maxAncestorNodes: number;
  ancestorBatchSize: number;
  tokenLimits: TokenExtractionLimits;
}

export const DEFAULT_LOCALIZATION_BUDGETS: LocalizationBudgets = {
  perSuffixCap: 50,
  perFileLineCap: 100,
  perSymbolNameCap: 50,
  quantumRows: 15,
  maxDbRoundTrips: 150,
  maxTotalRetrievedRows: 5_000,
  maxAncestorDepth: 8,
  maxAncestorNodes: 2_000,
  ancestorBatchSize: 250,
  tokenLimits: DEFAULT_TOKEN_EXTRACTION_LIMITS,
};

export interface EvidenceGroupResult {
  groupId: string;
  symptomId: string;
  evidenceType: EvidenceType;
  normalizedToken: string;
  rawToken: string;
  certainty: LocalizationCertainty;
  ambiguityReason: LocalizationAmbiguityReason | null;
  matchCount: number;
  admitted: boolean;
  truncated: boolean;
  exhaustedBudget: string | null;
}

export interface LocalizedCandidate {
  symptomId: string;
  indexId: string;
  generation: number;
  symbolId: string | null;
  localizationKey: string;
  filePath: string;
  startLine: number | null;
  startColumn: number | null;
  matchKind: LocalizationMatchKind;
  score: number;
  matchedToken: string;
  certainty: LocalizationCertainty;
  ambiguityReason: LocalizationAmbiguityReason | null;
  evidenceGroupIds: string[];
  truncated: boolean;
}

export interface SymptomLocalizationOutcome {
  symptomId: string;
  ordinal: number;
  outcome: LocalizationOutcome;
  truncated: boolean;
  exhaustedBudgets: string[];
  evidenceGroups: EvidenceGroupResult[];
  candidates: LocalizedCandidate[];
}

export interface InvestigationLocalizationResult {
  investigationId: string;
  indexId: string;
  generationId: string;
  generation: number;
  outcome: LocalizationOutcome;
  truncated: boolean;
  exhaustedBudgets: string[];
  symptoms: SymptomLocalizationOutcome[];
  candidates: LocalizedCandidate[];
}

interface PathLookupState {
  kind: 'PATH';
  key: string;
  normalizedPath: string;
  slotIndex: number;
  symptomOrdinal: number;
  priority: number;
  exactChecked: boolean;
  exactFile: IndexedFileRecord | null;
  suffixFiles: IndexedFileRecord[];
  suffixCursor: string | null;
  hasMore: boolean;
  admitted: boolean;
  truncated: boolean;
  exhaustedBudget: string | null;
}

interface SymbolNameLookupState {
  kind: 'SYMBOL_NAME';
  key: string;
  name: string;
  slotIndex: number;
  symptomOrdinal: number;
  priority: number;
  items: IndexedSymbolRecord[];
  cursor: SymbolNameCursor | null;
  hasMore: boolean;
  admitted: boolean;
  truncated: boolean;
  exhaustedBudget: string | null;
}

interface FileLineLookupState {
  kind: 'FILE_LINE';
  key: string;
  filePath: string;
  minLine: number;
  maxLine: number;
  slotIndex: number;
  symptomOrdinal: number;
  priority: number;
  items: IndexedSymbolRecord[];
  cursor: FileLineSymbolCursor | null;
  hasMore: boolean;
  admitted: boolean;
  truncated: boolean;
  exhaustedBudget: string | null;
}

type RetrievalTask = PathLookupState | SymbolNameLookupState | FileLineLookupState;

type AncestorChainStatus =
  | 'PENDING'
  | 'COMPLETE'
  | 'CYCLE_DETECTED'
  | 'MISSING_PARENT'
  | 'MAX_DEPTH_EXCEEDED'
  | 'BUDGET_EXHAUSTED';

interface AncestorChainState {
  groupId: string;
  groupOrder: number;
  seed: IndexedSymbolRecord;
  chainNames: string[];
  visited: Set<string>;
  nextParentId: string | null;
  status: AncestorChainStatus;
  budgetExhaustedReason?: 'ANCESTOR_BUDGET_EXHAUSTED' | 'GLOBAL_ROUND_TRIP_BUDGET';
}

const MATCH_KIND_PRIORITY: Record<LocalizationMatchKind, number> = {
  FILE_LINE_HIT: 0,
  EXACT_PATH: 1,
  QUALIFIED_NAME: 2,
  EXACT_SYMBOL: 3,
  PATH_SUFFIX: 4,
};

const CERTAINTY_RANK: Record<LocalizationCertainty, number> = {
  EXACT: 3,
  FILE_ONLY: 2,
  AMBIGUOUS: 1,
};

function compareNullableAsc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function compareStrings(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareCandidatesForSymptom(a: LocalizedCandidate, b: LocalizedCandidate): number {
  return (
    b.score - a.score ||
    MATCH_KIND_PRIORITY[a.matchKind] - MATCH_KIND_PRIORITY[b.matchKind] ||
    compareStrings(a.filePath, b.filePath) ||
    compareNullableAsc(a.startLine, b.startLine) ||
    compareNullableAsc(a.startColumn, b.startColumn) ||
    compareStrings(a.symbolId, b.symbolId) ||
    compareStrings(a.localizationKey, b.localizationKey)
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LocalizationCancelledError();
  }
}

function suffixSegmentCount(normalizedPath: string): number {
  return normalizedPath.split('/').length;
}

function chainMatchesSegments(chainNames: readonly string[], segments: readonly string[]): boolean {
  if (chainNames.length < segments.length) {
    return false;
  }
  const offset = chainNames.length - segments.length;
  for (let i = 0; i < segments.length; i += 1) {
    if (chainNames[offset + i] !== segments[i]) {
      return false;
    }
  }
  return true;
}

function reduceOutcome(
  truncated: boolean,
  candidates: readonly { certainty: LocalizationCertainty }[],
): LocalizationOutcome {
  if (truncated) {
    return 'AMBIGUOUS';
  }
  if (candidates.length === 0) {
    return 'UNLOCALIZED';
  }
  if (candidates.some((c) => c.certainty === 'EXACT')) {
    return 'EXACT';
  }
  if (candidates.some((c) => c.certainty === 'AMBIGUOUS')) {
    return 'AMBIGUOUS';
  }
  return 'FILE_ONLY';
}

function reduceInvestigationOutcome(
  truncated: boolean,
  symptoms: readonly SymptomLocalizationOutcome[],
  candidates: readonly LocalizedCandidate[],
): LocalizationOutcome {
  if (truncated) {
    return 'AMBIGUOUS';
  }
  if (candidates.length === 0) {
    return 'UNLOCALIZED';
  }
  if (symptoms.some((s) => s.outcome === 'EXACT')) {
    return 'EXACT';
  }
  if (symptoms.some((s) => s.outcome === 'AMBIGUOUS')) {
    return 'AMBIGUOUS';
  }
  return 'FILE_ONLY';
}

/**
 * Deterministic, read-only symptom localization engine.
 * Enforces ownership verification, fair round-robin retrieval budgets,
 * exact-path precedence, strict-containment span selection, per-chain
 * ancestor completeness, and evidence-group-scoped ambiguity semantics.
 */
export async function localizeInvestigationSymptoms(
  lookup: LocalizationLookupPort,
  input: LocalizationOwnershipInput,
  options: {
    budgets?: Partial<LocalizationBudgets>;
    signal?: AbortSignal;
  } = {},
): Promise<InvestigationLocalizationResult> {
  const budgets: LocalizationBudgets = {
    ...DEFAULT_LOCALIZATION_BUDGETS,
    ...options.budgets,
    tokenLimits: {
      ...DEFAULT_TOKEN_EXTRACTION_LIMITS,
      ...options.budgets?.tokenLimits,
    },
  };
  const signal = options.signal;

  throwIfAborted(signal);
  const scope = await lookup.verifyOwnershipAndScope(input, signal);

  const sortedSymptoms = [...input.symptoms].sort((a, b) => a.ordinal - b.ordinal);
  const extractedBySymptom = sortedSymptoms.map((symptom) => ({
    symptom,
    tokens: extractSymptomTokens(symptom.description, budgets.tokenLimits),
  }));

  // Build deduplicated primary retrieval tasks (PATH and SYMBOL_NAME) in fair interleaved order.
  const primaryTasks = new Map<string, RetrievalTask>();

  const registerPathTask = (
    normalizedPath: string,
    slotIndex: number,
    symptomOrdinal: number,
    priority: number,
  ) => {
    const key = `PATH:${normalizedPath}`;
    if (primaryTasks.has(key)) return;
    primaryTasks.set(key, {
      kind: 'PATH',
      key,
      normalizedPath,
      slotIndex,
      symptomOrdinal,
      priority,
      exactChecked: false,
      exactFile: null,
      suffixFiles: [],
      suffixCursor: null,
      hasMore: true,
      admitted: false,
      truncated: false,
      exhaustedBudget: null,
    });
  };

  const registerSymbolTask = (
    name: string,
    slotIndex: number,
    symptomOrdinal: number,
    priority: number,
  ) => {
    const key = `SYMBOL_NAME:${name}`;
    if (primaryTasks.has(key)) return;
    primaryTasks.set(key, {
      kind: 'SYMBOL_NAME',
      key,
      name,
      slotIndex,
      symptomOrdinal,
      priority,
      items: [],
      cursor: null,
      hasMore: true,
      admitted: false,
      truncated: false,
      exhaustedBudget: null,
    });
  };

  for (const { symptom, tokens } of extractedBySymptom) {
    let slot = 0;
    for (const hint of tokens.fileLineHints) {
      registerPathTask(hint.normalizedPath, slot++, symptom.ordinal, 0);
    }
    for (const pathTok of tokens.pathTokens) {
      registerPathTask(pathTok.normalizedPath, slot++, symptom.ordinal, 1);
    }
    for (const qn of tokens.qualifiedNames) {
      registerSymbolTask(qn.terminalName, slot++, symptom.ordinal, 2);
    }
    for (const sym of tokens.symbolNames) {
      registerSymbolTask(sym.name, slot++, symptom.ordinal, 3);
    }
  }

  let dbRoundTrips = 0;
  let totalRetrievedRows = 0;

  const canSpendRoundTrip = (): boolean => dbRoundTrips < budgets.maxDbRoundTrips;

  const executeTaskTurn = async (task: RetrievalTask): Promise<void> => {
    throwIfAborted(signal);
    if (!canSpendRoundTrip()) {
      task.truncated = true;
      task.exhaustedBudget ??= 'GLOBAL_ROUND_TRIP_BUDGET';
      return;
    }

    if (task.kind === 'PATH') {
      if (!task.exactChecked) {
        if (totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
          task.truncated = true;
          task.exhaustedBudget ??= 'GLOBAL_ROW_BUDGET';
          return;
        }
        task.admitted = true;
        dbRoundTrips += 1;
        const exact = await lookup.findExactFile(scope, task.normalizedPath, signal);
        task.exactChecked = true;
        if (exact) {
          totalRetrievedRows += 1;
          task.exactFile = exact;
          task.hasMore = false;
          return;
        }
        // Exact path not found; fall through to suffix fallback if budget permits.
        if (!canSpendRoundTrip()) {
          task.truncated = true;
          task.exhaustedBudget ??= 'GLOBAL_ROUND_TRIP_BUDGET';
          return;
        }
      }

      const capRemaining = budgets.perSuffixCap - task.suffixFiles.length;
      const globalRemaining = budgets.maxTotalRetrievedRows - totalRetrievedRows;
      const effectiveLimit = Math.min(budgets.quantumRows, capRemaining, globalRemaining);
      if (effectiveLimit <= 0) {
        task.truncated = true;
        task.exhaustedBudget ??= capRemaining <= 0 ? 'PER_GROUP_ROW_CAP' : 'GLOBAL_ROW_BUDGET';
        return;
      }

      task.admitted = true;
      dbRoundTrips += 1;
      const page = await lookup.findSuffixFilesPage(
        scope,
        {
          suffix: task.normalizedPath,
          limit: effectiveLimit,
          cursorPath: task.suffixCursor,
        },
        signal,
      );
      totalRetrievedRows += page.items.length;
      task.suffixFiles.push(...page.items);
      task.suffixCursor = page.nextCursor;
      task.hasMore = page.hasMore;
      if (page.hasMore && task.suffixFiles.length >= budgets.perSuffixCap) {
        task.truncated = true;
        task.exhaustedBudget ??= 'PER_GROUP_ROW_CAP';
      } else if (page.hasMore && totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
        task.truncated = true;
        task.exhaustedBudget ??= 'GLOBAL_ROW_BUDGET';
      }
      return;
    }

    if (task.kind === 'SYMBOL_NAME') {
      const capRemaining = budgets.perSymbolNameCap - task.items.length;
      const globalRemaining = budgets.maxTotalRetrievedRows - totalRetrievedRows;
      const effectiveLimit = Math.min(budgets.quantumRows, capRemaining, globalRemaining);
      if (effectiveLimit <= 0) {
        task.truncated = true;
        task.exhaustedBudget ??= capRemaining <= 0 ? 'PER_GROUP_ROW_CAP' : 'GLOBAL_ROW_BUDGET';
        return;
      }

      task.admitted = true;
      dbRoundTrips += 1;
      const page = await lookup.findSymbolsByNamePage(
        scope,
        {
          name: task.name,
          limit: effectiveLimit,
          cursor: task.cursor,
        },
        signal,
      );
      totalRetrievedRows += page.items.length;
      task.items.push(...page.items);
      task.cursor = page.nextCursor;
      task.hasMore = page.hasMore;
      if (page.hasMore && task.items.length >= budgets.perSymbolNameCap) {
        task.truncated = true;
        task.exhaustedBudget ??= 'PER_GROUP_ROW_CAP';
      } else if (page.hasMore && totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
        task.truncated = true;
        task.exhaustedBudget ??= 'GLOBAL_ROW_BUDGET';
      }
      return;
    }

    // FILE_LINE task
    const capRemaining = budgets.perFileLineCap - task.items.length;
    const globalRemaining = budgets.maxTotalRetrievedRows - totalRetrievedRows;
    const effectiveLimit = Math.min(budgets.quantumRows, capRemaining, globalRemaining);
    if (effectiveLimit <= 0) {
      task.truncated = true;
      task.exhaustedBudget ??= capRemaining <= 0 ? 'PER_GROUP_ROW_CAP' : 'GLOBAL_ROW_BUDGET';
      return;
    }

    task.admitted = true;
    dbRoundTrips += 1;
    const page = await lookup.findSymbolsInFileLinesPage(
      scope,
      {
        filePath: task.filePath,
        minLine: task.minLine,
        maxLine: task.maxLine,
        limit: effectiveLimit,
        cursor: task.cursor,
      },
      signal,
    );
    totalRetrievedRows += page.items.length;
    task.items.push(...page.items);
    task.cursor = page.nextCursor;
    task.hasMore = page.hasMore;
    if (page.hasMore && task.items.length >= budgets.perFileLineCap) {
      task.truncated = true;
      task.exhaustedBudget ??= 'PER_GROUP_ROW_CAP';
    } else if (page.hasMore && totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
      task.truncated = true;
      task.exhaustedBudget ??= 'GLOBAL_ROW_BUDGET';
    }
  };

  const runFairScheduler = async (tasks: RetrievalTask[]) => {
    tasks.sort(
      (a, b) =>
        a.slotIndex - b.slotIndex ||
        a.symptomOrdinal - b.symptomOrdinal ||
        a.priority - b.priority ||
        compareStrings(a.key, b.key),
    );

    // Phase 1: Guaranteed single-quantum admission in fair interleaved order.
    for (const task of tasks) {
      if (!canSpendRoundTrip() || totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
        task.truncated = true;
        task.exhaustedBudget ??= !canSpendRoundTrip()
          ? 'GLOBAL_ROUND_TRIP_BUDGET'
          : 'GLOBAL_ROW_BUDGET';
        continue;
      }
      await executeTaskTurn(task);
    }

    // Phase 2: Round-robin continuation turns for admitted tasks with remaining data.
    let progress = true;
    while (progress && canSpendRoundTrip() && totalRetrievedRows < budgets.maxTotalRetrievedRows) {
      progress = false;
      for (const task of tasks) {
        if (!task.hasMore || task.truncated) {
          continue;
        }
        if (!canSpendRoundTrip() || totalRetrievedRows >= budgets.maxTotalRetrievedRows) {
          task.truncated = true;
          task.exhaustedBudget ??= !canSpendRoundTrip()
            ? 'GLOBAL_ROUND_TRIP_BUDGET'
            : 'GLOBAL_ROW_BUDGET';
          continue;
        }
        progress = true;
        await executeTaskTurn(task);
      }
    }

    // Mark any unfinished tasks when global budgets were hit.
    for (const task of tasks) {
      if (task.hasMore && !task.truncated) {
        task.truncated = true;
        task.exhaustedBudget ??= !canSpendRoundTrip()
          ? 'GLOBAL_ROUND_TRIP_BUDGET'
          : 'GLOBAL_ROW_BUDGET';
      }
    }
  };

  const orderedPrimaryTasks = [...primaryTasks.values()];
  await runFairScheduler(orderedPrimaryTasks);

  // Schedule FILE_LINE symbol tasks for resolved eligible files from FILE_LINE_HINTs.
  const fileLineTasks = new Map<string, FileLineLookupState>();
  for (const { symptom, tokens } of extractedBySymptom) {
    let slot = 0;
    for (const hint of tokens.fileLineHints) {
      const pathTask = primaryTasks.get(`PATH:${hint.normalizedPath}`) as
        PathLookupState | undefined;
      if (!pathTask) continue;
      const matchedFiles = pathTask.exactFile ? [pathTask.exactFile] : pathTask.suffixFiles;
      for (const file of matchedFiles) {
        const key = `FILE_LINE:${file.path}`;
        const existing = fileLineTasks.get(key);
        if (existing) {
          existing.minLine = Math.min(existing.minLine, hint.line);
          existing.maxLine = Math.max(existing.maxLine, hint.line);
        } else {
          fileLineTasks.set(key, {
            kind: 'FILE_LINE',
            key,
            filePath: file.path,
            minLine: hint.line,
            maxLine: hint.line,
            slotIndex: slot++,
            symptomOrdinal: symptom.ordinal,
            priority: 0,
            items: [],
            cursor: null,
            hasMore: true,
            admitted: false,
            truncated: false,
            exhaustedBudget: null,
          });
        }
      }
    }
  }

  if (fileLineTasks.size > 0) {
    await runFairScheduler([...fileLineTasks.values()]);
  }

  // Per-chain ancestor BFS for QUALIFIED_NAME evidence groups whose symbols have parentSymbolId.
  const ancestorChainsByGroup = new Map<string, AncestorChainState[]>();
  const allPendingChains: AncestorChainState[] = [];
  let groupOrderCounter = 0;

  for (const { symptom, tokens } of extractedBySymptom) {
    for (const qn of tokens.qualifiedNames) {
      const groupId = `${symptom.id}::QUALIFIED_NAME::${qn.canonicalQualifiedName}`;
      const groupOrder = groupOrderCounter++;
      const symTask = primaryTasks.get(`SYMBOL_NAME:${qn.terminalName}`) as
        SymbolNameLookupState | undefined;
      const chains: AncestorChainState[] = [];
      if (symTask) {
        const sortedSeeds = [...symTask.items].sort((a, b) =>
          compareStrings(a.symbolId, b.symbolId),
        );
        for (const seed of sortedSeeds) {
          if (seed.fullyQualifiedName === qn.canonicalQualifiedName) {
            continue;
          }
          if (seed.parentSymbolId === null) {
            continue;
          }
          const chain: AncestorChainState = {
            groupId,
            groupOrder,
            seed,
            chainNames: [seed.name],
            visited: new Set([seed.symbolId]),
            nextParentId: seed.parentSymbolId,
            status: 'PENDING',
          };
          chains.push(chain);
          allPendingChains.push(chain);
        }
      }
      ancestorChainsByGroup.set(groupId, chains);
    }
  }

  const budgetState = { dbRoundTrips };
  await resolveAncestorChainsFairly(lookup, scope, allPendingChains, budgets, budgetState, signal);
  dbRoundTrips = budgetState.dbRoundTrips;

  // Assemble per-symptom evidence groups, candidates, and outcomes.
  const symptomOutcomes: SymptomLocalizationOutcome[] = [];

  for (const { symptom, tokens } of extractedBySymptom) {
    const evidenceGroups: EvidenceGroupResult[] = [];
    const candidateMap = new Map<string, LocalizedCandidate>();

    const recordCandidate = (inputCand: {
      symbolId: string | null;
      filePath: string;
      startLine: number | null;
      startColumn: number | null;
      matchKind: LocalizationMatchKind;
      score: number;
      matchedToken: string;
      certainty: LocalizationCertainty;
      ambiguityReason: LocalizationAmbiguityReason | null;
      groupId: string;
      truncated: boolean;
    }) => {
      const localizationKey = computeInvestigationLocalizationKey({
        symptomId: symptom.id,
        matchKind: inputCand.matchKind,
        filePath: inputCand.filePath,
        symbolId: inputCand.symbolId,
        startLine: inputCand.startLine,
        startColumn: inputCand.startColumn,
      });

      const existing = candidateMap.get(localizationKey);
      if (!existing) {
        candidateMap.set(localizationKey, {
          symptomId: symptom.id,
          indexId: scope.indexId,
          generation: scope.generation,
          symbolId: inputCand.symbolId,
          localizationKey,
          filePath: inputCand.filePath,
          startLine: inputCand.startLine,
          startColumn: inputCand.startColumn,
          matchKind: inputCand.matchKind,
          score: inputCand.score,
          matchedToken: inputCand.matchedToken,
          certainty: inputCand.certainty,
          ambiguityReason: inputCand.ambiguityReason,
          evidenceGroupIds: [inputCand.groupId],
          truncated: inputCand.truncated,
        });
        return;
      }

      if (!existing.evidenceGroupIds.includes(inputCand.groupId)) {
        existing.evidenceGroupIds.push(inputCand.groupId);
      }
      if (
        inputCand.score > existing.score ||
        (inputCand.score === existing.score &&
          compareStrings(inputCand.matchedToken, existing.matchedToken) < 0)
      ) {
        existing.score = inputCand.score;
        existing.matchedToken = inputCand.matchedToken;
      }
      if (CERTAINTY_RANK[inputCand.certainty] > CERTAINTY_RANK[existing.certainty]) {
        existing.certainty = inputCand.certainty;
        existing.ambiguityReason = inputCand.ambiguityReason;
      }
      existing.truncated = existing.truncated && inputCand.truncated;
    };

    // 1. FILE_LINE_HINT groups
    for (const hint of tokens.fileLineHints) {
      const groupId = `${symptom.id}::FILE_LINE_HINT::${hint.normalizedPath}:${hint.line}:${hint.column ?? ''}`;
      const pathTask = primaryTasks.get(`PATH:${hint.normalizedPath}`) as
        PathLookupState | undefined;
      const evaluation = evaluateFileLineHintGroup(
        groupId,
        symptom.id,
        hint,
        pathTask,
        fileLineTasks,
      );
      evidenceGroups.push(evaluation.group);
      for (const cand of evaluation.candidates) {
        recordCandidate(cand);
      }
    }

    // 2. PATH_TOKEN groups
    for (const pathTok of tokens.pathTokens) {
      const groupId = `${symptom.id}::PATH_TOKEN::${pathTok.normalizedPath}`;
      const pathTask = primaryTasks.get(`PATH:${pathTok.normalizedPath}`) as
        PathLookupState | undefined;
      const evaluation = evaluatePathTokenGroup(groupId, symptom.id, pathTok, pathTask);
      evidenceGroups.push(evaluation.group);
      for (const cand of evaluation.candidates) {
        recordCandidate(cand);
      }
    }

    // 3. QUALIFIED_NAME groups
    for (const qn of tokens.qualifiedNames) {
      const groupId = `${symptom.id}::QUALIFIED_NAME::${qn.canonicalQualifiedName}`;
      const symTask = primaryTasks.get(`SYMBOL_NAME:${qn.terminalName}`) as
        SymbolNameLookupState | undefined;
      const chains = ancestorChainsByGroup.get(groupId) ?? [];
      const evaluation = evaluateQualifiedNameGroup(groupId, symptom.id, qn, symTask, chains);
      evidenceGroups.push(evaluation.group);
      for (const cand of evaluation.candidates) {
        recordCandidate(cand);
      }
    }

    // 4. SYMBOL_NAME groups
    for (const symTok of tokens.symbolNames) {
      const groupId = `${symptom.id}::SYMBOL_NAME::${symTok.name}`;
      const symTask = primaryTasks.get(`SYMBOL_NAME:${symTok.name}`) as
        SymbolNameLookupState | undefined;
      const evaluation = evaluateSymbolNameGroup(groupId, symptom.id, symTok, symTask);
      evidenceGroups.push(evaluation.group);
      for (const cand of evaluation.candidates) {
        recordCandidate(cand);
      }
    }

    const sortedCandidates = [...candidateMap.values()]
      .sort(compareCandidatesForSymptom)
      .slice(0, MAX_LOCALIZATIONS_PER_SYMPTOM);

    const symptomTruncated = evidenceGroups.some((g) => g.truncated);
    const symptomExhaustedBudgets = [
      ...new Set(
        evidenceGroups.map((g) => g.exhaustedBudget).filter((b): b is string => b !== null),
      ),
    ];

    symptomOutcomes.push({
      symptomId: symptom.id,
      ordinal: symptom.ordinal,
      outcome: reduceOutcome(symptomTruncated, sortedCandidates),
      truncated: symptomTruncated,
      exhaustedBudgets: symptomExhaustedBudgets,
      evidenceGroups,
      candidates: sortedCandidates,
    });
  }

  // Global candidate ordering and truncation to MAX_LOCALIZATIONS_PER_INVESTIGATION (100).
  const ordinalBySymptomId = new Map(sortedSymptoms.map((s) => [s.id, s.ordinal]));
  const globalCandidates = symptomOutcomes
    .flatMap((s) => s.candidates)
    .sort((a, b) => {
      const scoreDiff = b.score - a.score;
      if (scoreDiff !== 0) return scoreDiff;
      const ordDiff =
        (ordinalBySymptomId.get(a.symptomId) ?? 0) - (ordinalBySymptomId.get(b.symptomId) ?? 0);
      if (ordDiff !== 0) return ordDiff;
      return compareCandidatesForSymptom(a, b);
    })
    .slice(0, MAX_LOCALIZATIONS_PER_INVESTIGATION);

  const investigationTruncated = symptomOutcomes.some((s) => s.truncated);
  const investigationExhaustedBudgets = [
    ...new Set(symptomOutcomes.flatMap((s) => s.exhaustedBudgets)),
  ];

  return {
    investigationId: scope.investigationId,
    indexId: scope.indexId,
    generationId: scope.generationId,
    generation: scope.generation,
    outcome: reduceInvestigationOutcome(investigationTruncated, symptomOutcomes, globalCandidates),
    truncated: investigationTruncated,
    exhaustedBudgets: investigationExhaustedBudgets,
    symptoms: symptomOutcomes,
    candidates: globalCandidates,
  };
}

async function resolveAncestorChainsFairly(
  lookup: LocalizationLookupPort,
  scope: PinnedLocalizationScope,
  chains: AncestorChainState[],
  budgets: LocalizationBudgets,
  budgetState: { dbRoundTrips: number },
  signal?: AbortSignal,
): Promise<void> {
  if (chains.length === 0) {
    return;
  }

  chains.sort(
    (a, b) => a.groupOrder - b.groupOrder || compareStrings(a.seed.symbolId, b.seed.symbolId),
  );

  let fetchedAncestorNodes = 0;

  for (let depth = 1; depth <= budgets.maxAncestorDepth; depth += 1) {
    throwIfAborted(signal);
    const active = chains.filter((c) => c.status === 'PENDING' && c.nextParentId !== null);
    if (active.length === 0) {
      break;
    }

    if (budgetState.dbRoundTrips >= budgets.maxDbRoundTrips) {
      for (const chain of active) {
        chain.status = 'BUDGET_EXHAUSTED';
        chain.budgetExhaustedReason = 'GLOBAL_ROUND_TRIP_BUDGET';
      }
      break;
    }

    const orderedParentIds: string[] = [];
    const seenAtDepth = new Set<string>();
    for (const chain of active) {
      const pid = chain.nextParentId!;
      if (!seenAtDepth.has(pid)) {
        seenAtDepth.add(pid);
        orderedParentIds.push(pid);
      }
    }

    const remainingNodeBudget = Math.max(0, budgets.maxAncestorNodes - fetchedAncestorNodes);
    const admittedList = orderedParentIds.slice(0, remainingNodeBudget);

    const fetchedIds = new Set<string>();
    const fetchedMap = new Map<string, AncestorSymbolRecord>();
    let roundTripExhaustedMidDepth = false;

    for (let i = 0; i < admittedList.length; i += budgets.ancestorBatchSize) {
      if (budgetState.dbRoundTrips >= budgets.maxDbRoundTrips) {
        roundTripExhaustedMidDepth = true;
        break;
      }
      const batch = admittedList.slice(i, i + budgets.ancestorBatchSize);
      budgetState.dbRoundTrips += 1;
      const rows = await lookup.findAncestorSymbolsByIds(scope, batch, signal);
      fetchedAncestorNodes += batch.length;
      for (const id of batch) {
        fetchedIds.add(id);
      }
      for (const row of rows) {
        fetchedMap.set(row.symbolId, row);
      }
    }

    for (const chain of active) {
      const pid = chain.nextParentId!;
      if (!fetchedIds.has(pid)) {
        chain.status = 'BUDGET_EXHAUSTED';
        chain.budgetExhaustedReason = roundTripExhaustedMidDepth
          ? 'GLOBAL_ROUND_TRIP_BUDGET'
          : 'ANCESTOR_BUDGET_EXHAUSTED';
        continue;
      }
      const parent = fetchedMap.get(pid);
      if (!parent) {
        chain.status = 'MISSING_PARENT';
        continue;
      }
      if (chain.visited.has(parent.symbolId)) {
        chain.status = 'CYCLE_DETECTED';
        continue;
      }
      chain.visited.add(parent.symbolId);
      chain.chainNames.unshift(parent.name);
      if (parent.parentSymbolId === null) {
        chain.status = 'COMPLETE';
        chain.nextParentId = null;
      } else if (depth === budgets.maxAncestorDepth) {
        chain.status = 'MAX_DEPTH_EXCEEDED';
        chain.nextParentId = parent.parentSymbolId;
      } else {
        chain.nextParentId = parent.parentSymbolId;
      }
    }
  }
}

function evaluateFileLineHintGroup(
  groupId: string,
  symptomId: string,
  hint: ExtractedFileLineHint,
  pathTask: PathLookupState | undefined,
  fileLineTasks: ReadonlyMap<string, FileLineLookupState>,
): {
  group: EvidenceGroupResult;
  candidates: Array<{
    symbolId: string | null;
    filePath: string;
    startLine: number | null;
    startColumn: number | null;
    matchKind: LocalizationMatchKind;
    score: number;
    matchedToken: string;
    certainty: LocalizationCertainty;
    ambiguityReason: LocalizationAmbiguityReason | null;
    groupId: string;
    truncated: boolean;
  }>;
} {
  if (!pathTask || !pathTask.admitted) {
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'FILE_LINE_HINT',
        normalizedToken: `${hint.normalizedPath}:${hint.line}:${hint.column ?? ''}`,
        rawToken: hint.rawToken,
        certainty: 'AMBIGUOUS',
        ambiguityReason: 'RETRIEVAL_BUDGET_EXHAUSTED',
        matchCount: 0,
        admitted: false,
        truncated: true,
        exhaustedBudget: pathTask?.exhaustedBudget ?? 'GLOBAL_ROUND_TRIP_BUDGET',
      },
      candidates: [],
    };
  }

  const isExactPath = pathTask.exactFile !== null;
  const matchedFiles = isExactPath ? [pathTask.exactFile!] : pathTask.suffixFiles;

  if (matchedFiles.length === 0) {
    const truncated = pathTask.truncated;
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'FILE_LINE_HINT',
        normalizedToken: `${hint.normalizedPath}:${hint.line}:${hint.column ?? ''}`,
        rawToken: hint.rawToken,
        certainty: truncated ? 'AMBIGUOUS' : 'FILE_ONLY',
        ambiguityReason: truncated ? 'RETRIEVAL_BUDGET_EXHAUSTED' : null,
        matchCount: 0,
        admitted: true,
        truncated,
        exhaustedBudget: pathTask.exhaustedBudget,
      },
      candidates: [],
    };
  }

  const multiFile = matchedFiles.length > 1;
  let anyTruncated = pathTask.truncated;
  let exhaustedBudget = pathTask.exhaustedBudget;

  const emitted: Array<{
    symbolId: string | null;
    filePath: string;
    startLine: number | null;
    startColumn: number | null;
    matchKind: LocalizationMatchKind;
    score: number;
    matchedToken: string;
    certainty: LocalizationCertainty;
    ambiguityReason: LocalizationAmbiguityReason | null;
    groupId: string;
    truncated: boolean;
  }> = [];

  for (const file of matchedFiles) {
    const symTask = fileLineTasks.get(`FILE_LINE:${file.path}`);
    if (!symTask || !symTask.admitted) {
      anyTruncated = true;
      exhaustedBudget ??= symTask?.exhaustedBudget ?? 'GLOBAL_ROUND_TRIP_BUDGET';
      continue;
    }
    if (symTask.truncated) {
      anyTruncated = true;
      exhaustedBudget ??= symTask.exhaustedBudget;
    }
    const selection = selectEnclosingSymbols(symTask.items, hint.line, hint.column);
    if (selection.candidates.length === 0) {
      const certainty: LocalizationCertainty =
        anyTruncated || multiFile ? 'AMBIGUOUS' : 'FILE_ONLY';
      const ambiguityReason: LocalizationAmbiguityReason | null = anyTruncated
        ? 'RETRIEVAL_BUDGET_EXHAUSTED'
        : multiFile
          ? 'MULTIPLE_FILES_MATCH_SUFFIX'
          : null;
      emitted.push({
        symbolId: null,
        filePath: file.path,
        startLine: hint.line,
        startColumn: hint.column,
        matchKind: 'FILE_LINE_HIT',
        score: isExactPath ? 900 : 850,
        matchedToken: hint.rawToken,
        certainty,
        ambiguityReason,
        groupId,
        truncated: anyTruncated,
      });
    } else {
      const isAmbiguous = anyTruncated || multiFile || selection.isAmbiguous;
      const certainty: LocalizationCertainty = isAmbiguous ? 'AMBIGUOUS' : 'EXACT';
      const ambiguityReason: LocalizationAmbiguityReason | null = anyTruncated
        ? 'RETRIEVAL_BUDGET_EXHAUSTED'
        : multiFile
          ? 'MULTIPLE_FILES_MATCH_SUFFIX'
          : selection.isAmbiguous
            ? 'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS'
            : null;
      for (const sym of selection.candidates) {
        emitted.push({
          symbolId: sym.symbolId,
          filePath: file.path,
          startLine: hint.line,
          startColumn: hint.column ?? sym.startColumn,
          matchKind: 'FILE_LINE_HIT',
          score: isExactPath ? 1000 : 950,
          matchedToken: hint.rawToken,
          certainty,
          ambiguityReason,
          groupId,
          truncated: anyTruncated,
        });
      }
    }
  }

  const groupCertainty: LocalizationCertainty = anyTruncated
    ? 'AMBIGUOUS'
    : emitted.some((e) => e.certainty === 'EXACT') && emitted.length === 1
      ? 'EXACT'
      : emitted.some((e) => e.certainty === 'AMBIGUOUS')
        ? 'AMBIGUOUS'
        : 'FILE_ONLY';

  const groupReason: LocalizationAmbiguityReason | null = anyTruncated
    ? 'RETRIEVAL_BUDGET_EXHAUSTED'
    : multiFile
      ? 'MULTIPLE_FILES_MATCH_SUFFIX'
      : emitted.some((e) => e.ambiguityReason === 'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS')
        ? 'IDENTICAL_OR_OVERLAPPING_ENCLOSING_SYMBOLS'
        : null;

  return {
    group: {
      groupId,
      symptomId,
      evidenceType: 'FILE_LINE_HINT',
      normalizedToken: `${hint.normalizedPath}:${hint.line}:${hint.column ?? ''}`,
      rawToken: hint.rawToken,
      certainty: groupCertainty,
      ambiguityReason: groupReason,
      matchCount: emitted.length,
      admitted: true,
      truncated: anyTruncated,
      exhaustedBudget,
    },
    candidates: emitted,
  };
}

function evaluatePathTokenGroup(
  groupId: string,
  symptomId: string,
  pathTok: ExtractedPathToken,
  pathTask: PathLookupState | undefined,
): {
  group: EvidenceGroupResult;
  candidates: Array<{
    symbolId: string | null;
    filePath: string;
    startLine: number | null;
    startColumn: number | null;
    matchKind: LocalizationMatchKind;
    score: number;
    matchedToken: string;
    certainty: LocalizationCertainty;
    ambiguityReason: LocalizationAmbiguityReason | null;
    groupId: string;
    truncated: boolean;
  }>;
} {
  if (!pathTask || !pathTask.admitted) {
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'PATH_TOKEN',
        normalizedToken: pathTok.normalizedPath,
        rawToken: pathTok.rawToken,
        certainty: 'AMBIGUOUS',
        ambiguityReason: 'RETRIEVAL_BUDGET_EXHAUSTED',
        matchCount: 0,
        admitted: false,
        truncated: true,
        exhaustedBudget: pathTask?.exhaustedBudget ?? 'GLOBAL_ROUND_TRIP_BUDGET',
      },
      candidates: [],
    };
  }

  if (pathTask.exactFile) {
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'PATH_TOKEN',
        normalizedToken: pathTok.normalizedPath,
        rawToken: pathTok.rawToken,
        certainty: 'FILE_ONLY',
        ambiguityReason: null,
        matchCount: 1,
        admitted: true,
        truncated: false,
        exhaustedBudget: null,
      },
      candidates: [
        {
          symbolId: null,
          filePath: pathTask.exactFile.path,
          startLine: null,
          startColumn: null,
          matchKind: 'EXACT_PATH',
          score: 800,
          matchedToken: pathTok.rawToken,
          certainty: 'FILE_ONLY',
          ambiguityReason: null,
          groupId,
          truncated: false,
        },
      ],
    };
  }

  const files = pathTask.suffixFiles;
  const isAmbiguous = pathTask.truncated || files.length > 1;
  const certainty: LocalizationCertainty = isAmbiguous ? 'AMBIGUOUS' : 'FILE_ONLY';
  const ambiguityReason: LocalizationAmbiguityReason | null = pathTask.truncated
    ? 'RETRIEVAL_BUDGET_EXHAUSTED'
    : files.length > 1
      ? 'MULTIPLE_FILES_MATCH_SUFFIX'
      : null;
  const score = 500 + Math.min(suffixSegmentCount(pathTok.normalizedPath) * 10, 50);

  return {
    group: {
      groupId,
      symptomId,
      evidenceType: 'PATH_TOKEN',
      normalizedToken: pathTok.normalizedPath,
      rawToken: pathTok.rawToken,
      certainty,
      ambiguityReason,
      matchCount: files.length,
      admitted: true,
      truncated: pathTask.truncated,
      exhaustedBudget: pathTask.exhaustedBudget,
    },
    candidates: files.map((file) => ({
      symbolId: null,
      filePath: file.path,
      startLine: null,
      startColumn: null,
      matchKind: 'PATH_SUFFIX' as const,
      score,
      matchedToken: pathTok.rawToken,
      certainty,
      ambiguityReason,
      groupId,
      truncated: pathTask.truncated,
    })),
  };
}

function evaluateQualifiedNameGroup(
  groupId: string,
  symptomId: string,
  qn: ExtractedQualifiedName,
  symTask: SymbolNameLookupState | undefined,
  chains: readonly AncestorChainState[],
): {
  group: EvidenceGroupResult;
  candidates: Array<{
    symbolId: string | null;
    filePath: string;
    startLine: number | null;
    startColumn: number | null;
    matchKind: LocalizationMatchKind;
    score: number;
    matchedToken: string;
    certainty: LocalizationCertainty;
    ambiguityReason: LocalizationAmbiguityReason | null;
    groupId: string;
    truncated: boolean;
  }>;
} {
  if (!symTask || !symTask.admitted) {
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'QUALIFIED_NAME',
        normalizedToken: qn.canonicalQualifiedName,
        rawToken: qn.rawToken,
        certainty: 'AMBIGUOUS',
        ambiguityReason: 'RETRIEVAL_BUDGET_EXHAUSTED',
        matchCount: 0,
        admitted: false,
        truncated: true,
        exhaustedBudget: symTask?.exhaustedBudget ?? 'GLOBAL_ROUND_TRIP_BUDGET',
      },
      candidates: [],
    };
  }

  const matchedSymbols: IndexedSymbolRecord[] = [];
  for (const sym of symTask.items) {
    if (sym.fullyQualifiedName === qn.canonicalQualifiedName) {
      matchedSymbols.push(sym);
    }
  }
  for (const chain of chains) {
    if (chain.status === 'COMPLETE' && chainMatchesSegments(chain.chainNames, qn.segments)) {
      matchedSymbols.push(chain.seed);
    }
  }

  const exhaustedChain = chains.find((c) => c.status === 'BUDGET_EXHAUSTED');
  const ancestorBudgetExhausted = exhaustedChain !== undefined;
  const truncated = symTask.truncated || ancestorBudgetExhausted;
  const exhaustedBudget =
    symTask.exhaustedBudget ??
    (exhaustedChain ? (exhaustedChain.budgetExhaustedReason ?? 'ANCESTOR_BUDGET_EXHAUSTED') : null);

  const isAmbiguous = truncated || matchedSymbols.length > 1;
  const certainty: LocalizationCertainty = isAmbiguous ? 'AMBIGUOUS' : 'EXACT';
  const ambiguityReason: LocalizationAmbiguityReason | null = truncated
    ? 'RETRIEVAL_BUDGET_EXHAUSTED'
    : matchedSymbols.length > 1
      ? 'MULTIPLE_SYMBOLS_MATCH_QUALIFIED_NAME'
      : null;

  return {
    group: {
      groupId,
      symptomId,
      evidenceType: 'QUALIFIED_NAME',
      normalizedToken: qn.canonicalQualifiedName,
      rawToken: qn.rawToken,
      certainty,
      ambiguityReason,
      matchCount: matchedSymbols.length,
      admitted: true,
      truncated,
      exhaustedBudget,
    },
    candidates: matchedSymbols.map((sym) => ({
      symbolId: sym.symbolId,
      filePath: sym.filePath,
      startLine: sym.startLine,
      startColumn: sym.startColumn,
      matchKind: 'QUALIFIED_NAME' as const,
      score: 700 + (sym.isExported ? 20 : 0),
      matchedToken: qn.rawToken,
      certainty,
      ambiguityReason,
      groupId,
      truncated,
    })),
  };
}

function evaluateSymbolNameGroup(
  groupId: string,
  symptomId: string,
  symTok: ExtractedSymbolName,
  symTask: SymbolNameLookupState | undefined,
): {
  group: EvidenceGroupResult;
  candidates: Array<{
    symbolId: string | null;
    filePath: string;
    startLine: number | null;
    startColumn: number | null;
    matchKind: LocalizationMatchKind;
    score: number;
    matchedToken: string;
    certainty: LocalizationCertainty;
    ambiguityReason: LocalizationAmbiguityReason | null;
    groupId: string;
    truncated: boolean;
  }>;
} {
  if (!symTask || !symTask.admitted) {
    return {
      group: {
        groupId,
        symptomId,
        evidenceType: 'SYMBOL_NAME',
        normalizedToken: symTok.name,
        rawToken: symTok.rawToken,
        certainty: 'AMBIGUOUS',
        ambiguityReason: 'RETRIEVAL_BUDGET_EXHAUSTED',
        matchCount: 0,
        admitted: false,
        truncated: true,
        exhaustedBudget: symTask?.exhaustedBudget ?? 'GLOBAL_ROUND_TRIP_BUDGET',
      },
      candidates: [],
    };
  }

  const symbols = symTask.items;
  const isAmbiguous = symTask.truncated || symbols.length > 1;
  const certainty: LocalizationCertainty = isAmbiguous ? 'AMBIGUOUS' : 'EXACT';
  const ambiguityReason: LocalizationAmbiguityReason | null = symTask.truncated
    ? 'RETRIEVAL_BUDGET_EXHAUSTED'
    : symbols.length > 1
      ? 'MULTIPLE_SYMBOLS_MATCH_NAME'
      : null;

  return {
    group: {
      groupId,
      symptomId,
      evidenceType: 'SYMBOL_NAME',
      normalizedToken: symTok.name,
      rawToken: symTok.rawToken,
      certainty,
      ambiguityReason,
      matchCount: symbols.length,
      admitted: true,
      truncated: symTask.truncated,
      exhaustedBudget: symTask.exhaustedBudget,
    },
    candidates: symbols.map((sym) => ({
      symbolId: sym.symbolId,
      filePath: sym.filePath,
      startLine: sym.startLine,
      startColumn: sym.startColumn,
      matchKind: 'EXACT_SYMBOL' as const,
      score: 600 + (sym.isExported ? 20 : 0),
      matchedToken: symTok.rawToken,
      certainty,
      ambiguityReason,
      groupId,
      truncated: symTask.truncated,
    })),
  };
}
