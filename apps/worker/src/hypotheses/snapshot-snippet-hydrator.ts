import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import {
  canonicalJsonStringify,
  COMMIT_SHA_REGEX,
  type EvidenceItemAlias,
  type HypothesisSnippetAlias,
} from '@forgelens/contracts';
import { execGit, GitExecutionError, type GitExecOptions } from '../git/git-exec.js';
import { buildSnapshotStorageKey, resolveSnapshotPath } from '../git/snapshot-store.js';
import {
  type GitBlobEntry,
  readGitBlobsBatch,
  type ReadGitBlobsOptions,
} from '../indexing/git-blob-reader.js';
import type { HypothesisEvidenceSelectionResult } from './evidence-selector.js';
import {
  HypothesisContextCancelledError,
  type HypothesisContextScope,
  type HypothesisInventoryFileRecord,
} from './prisma-hypothesis-lookup.js';

export interface SnippetHydrationBudgets {
  maxFiles: number;
  maxBlobBytes: number;
  maxTotalBlobBytes: number;
  symbolContextLines: number;
  diagnosticContextLines: number;
  fileDefaultMaxLines: number;
  maxLinesPerSnippet: number;
  maxBytesPerSnippet: number;
  maxTotalSnippetBytes: number;
  blobReadTimeoutMs: number;
}

export const DEFAULT_SNIPPET_HYDRATION_BUDGETS: SnippetHydrationBudgets = {
  maxFiles: 20,
  maxBlobBytes: 262_144,
  maxTotalBlobBytes: 1_048_576,
  symbolContextLines: 10,
  diagnosticContextLines: 15,
  fileDefaultMaxLines: 60,
  maxLinesPerSnippet: 60,
  maxBytesPerSnippet: 4_096,
  maxTotalSnippetBytes: 32_768,
  blobReadTimeoutMs: 10_000,
};

export type SnapshotSnippetHydrationErrorCode =
  | 'INVALID_HYDRATION_INPUT'
  | 'INVALID_HYDRATION_BUDGETS'
  | 'INVALID_STORAGE_KEY'
  | 'SNAPSHOT_MISSING_OR_CORRUPT'
  | 'GIT_BLOB_MISSING'
  | 'NOT_BLOB'
  | 'BATCH_ORDER_MISMATCH'
  | 'OBJECT_SHA_MISMATCH'
  | 'BLOB_SIZE_MISMATCH'
  | 'GIT_BLOB_READ_TIMEOUT'
  | 'SPAWN_ERROR'
  | 'BATCH_EXIT_ERROR';

export class SnapshotSnippetHydrationError extends Error {
  readonly code: SnapshotSnippetHydrationErrorCode;
  readonly retryable: boolean;

  constructor(code: SnapshotSnippetHydrationErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = 'SnapshotSnippetHydrationError';
    this.code = code;
    this.retryable = retryable;
  }
}

export type SnippetOmissionReason =
  | 'EXCLUDED_OR_NOT_IN_INVENTORY'
  | 'NON_BLOB_INVENTORY_ENTRY'
  | 'BINARY_FILE'
  | 'BLOB_TOO_LARGE_INVENTORY'
  | 'MAX_FILES_EXCEEDED'
  | 'MAX_TOTAL_BLOB_BYTES_EXCEEDED'
  | 'INVALID_UTF8'
  | 'BINARY_CONTENT'
  | 'EMPTY_FILE'
  | 'WINDOW_LINE_LIMIT'
  | 'SNIPPET_BYTE_LIMIT'
  | 'MAX_TOTAL_SNIPPET_BYTES_EXCEEDED';

export interface HydratedSnippetOmission {
  filePath: string;
  reason: SnippetOmissionReason;
  requestingAliases: EvidenceItemAlias[];
}

export interface HydratedSourceSnippet {
  alias: HypothesisSnippetAlias;
  snippetKey: string;
  snippetSha256: string;
  filePath: string;
  objectSha: string;
  commitSha: string;
  startLine: number;
  endLine: number;
  byteLength: number;
  content: string;
  requestingAliases: EvidenceItemAlias[];
}

export interface HydrateSnapshotSnippetsInput {
  runId: string;
  snapshotStorageDir: string;
  scope: HypothesisContextScope;
  selection: HypothesisEvidenceSelectionResult;
  budgets?: Partial<SnippetHydrationBudgets>;
  signal?: AbortSignal;
}

export interface SnapshotSnippetHydrationDeps {
  readBlobs?: (options: ReadGitBlobsOptions) => Promise<GitBlobEntry[]>;
  verifySnapshot?: (
    bareRepoPath: string,
    commitSha: string,
    execOptions: GitExecOptions,
  ) => Promise<void>;
}

export interface SnapshotSnippetHydrationResult {
  snippets: HydratedSourceSnippet[];
  totalSnippetBytes: number;
  blobBytesRead: number;
  admittedFileCount: number;
  snippetTruncated: boolean;
  omissions: HydratedSnippetOmission[];
  omissionReasons: SnippetOmissionReason[];
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseAliasIndex(alias: EvidenceItemAlias): number {
  return Number.parseInt(alias.slice(1), 10);
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HypothesisContextCancelledError('Snapshot snippet hydration cancelled');
  }
}

function normalizeRepoRelativePath(filePath: string): string {
  const unixPath = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (
    unixPath.length === 0 ||
    unixPath.startsWith('/') ||
    unixPath.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new SnapshotSnippetHydrationError(
      'INVALID_HYDRATION_INPUT',
      'Invalid repository-relative file path in evidence selection',
      false,
    );
  }
  return unixPath;
}

function validateBudgets(
  overrides: Partial<SnippetHydrationBudgets> | undefined,
): SnippetHydrationBudgets {
  const merged: SnippetHydrationBudgets = {
    ...DEFAULT_SNIPPET_HYDRATION_BUDGETS,
    ...overrides,
  };
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isInteger(value) || value < 1) {
      throw new SnapshotSnippetHydrationError(
        'INVALID_HYDRATION_BUDGETS',
        `Snippet hydration budget '${key}' must be a positive integer`,
        false,
      );
    }
  }
  return merged;
}

function classifyGitError(err: unknown): never {
  if (err instanceof HypothesisContextCancelledError) {
    throw err;
  }
  if (err instanceof SnapshotSnippetHydrationError) {
    throw err;
  }
  if (err instanceof GitExecutionError) {
    switch (err.code) {
      case 'GIT_BLOB_READ_ABORTED':
      case 'GIT_ABORTED':
        throw new HypothesisContextCancelledError('Snapshot snippet hydration cancelled');
      case 'GIT_BLOB_READ_TIMEOUT':
      case 'GIT_TIMEOUT':
        throw new SnapshotSnippetHydrationError(
          'GIT_BLOB_READ_TIMEOUT',
          'Timed out reading snapshot blob',
          true,
        );
      case 'GIT_SPAWN_ERROR':
        throw new SnapshotSnippetHydrationError(
          'SPAWN_ERROR',
          'Failed to spawn Git blob reader',
          true,
        );
      case 'GIT_BATCH_EXIT_ERROR':
        throw new SnapshotSnippetHydrationError(
          'BATCH_EXIT_ERROR',
          'Git blob reader exited unexpectedly',
          true,
        );
      case 'GIT_BLOB_MISSING':
        throw new SnapshotSnippetHydrationError(
          'GIT_BLOB_MISSING',
          'Expected Git blob is missing from snapshot',
          false,
        );
      case 'GIT_OBJECT_NOT_BLOB':
        throw new SnapshotSnippetHydrationError(
          'NOT_BLOB',
          'Expected Git blob object but found another object type',
          false,
        );
      case 'GIT_BLOB_TOO_LARGE':
      case 'GIT_BATCH_TOTAL_BYTES_EXCEEDED':
        throw new SnapshotSnippetHydrationError(
          'BLOB_SIZE_MISMATCH',
          'Snapshot blob size exceeded inventory/configured limit',
          false,
        );
      case 'GIT_BATCH_ORDER_MISMATCH':
      case 'GIT_BATCH_MALFORMED_HEADER':
      case 'GIT_BATCH_MALFORMED_OUTPUT':
      case 'GIT_BATCH_MISSING_DELIMITER':
      case 'GIT_BATCH_TRUNCATED':
      case 'GIT_INVALID_OBJECT_SHA':
        throw new SnapshotSnippetHydrationError(
          'BATCH_ORDER_MISMATCH',
          'Git blob batch protocol mismatch',
          false,
        );
      case 'INVALID_STORAGE_KEY':
        throw new SnapshotSnippetHydrationError(
          'INVALID_STORAGE_KEY',
          'Snapshot storage key escapes storage root',
          false,
        );
      case 'SNAPSHOT_MISSING':
      case 'CORRUPT_SNAPSHOT':
      case 'INVALID_COMMIT_SHA':
        throw new SnapshotSnippetHydrationError(
          'SNAPSHOT_MISSING_OR_CORRUPT',
          'Pinned repository snapshot is missing or corrupt',
          false,
        );
      default:
        throw new SnapshotSnippetHydrationError(
          'SNAPSHOT_MISSING_OR_CORRUPT',
          `Snapshot operation failed (${err.code})`,
          err.retryable,
        );
    }
  }
  throw new SnapshotSnippetHydrationError(
    'SNAPSHOT_MISSING_OR_CORRUPT',
    'Unexpected snapshot hydration failure',
    false,
  );
}

async function defaultVerifySnapshot(
  bareRepoPath: string,
  commitSha: string,
  execOptions: GitExecOptions,
): Promise<void> {
  try {
    const stat = await fs.stat(bareRepoPath);
    if (!stat.isDirectory()) {
      throw new SnapshotSnippetHydrationError(
        'SNAPSHOT_MISSING_OR_CORRUPT',
        'Snapshot path is not a directory',
        false,
      );
    }
  } catch (err) {
    if (err instanceof SnapshotSnippetHydrationError) throw err;
    throw new SnapshotSnippetHydrationError(
      'SNAPSHOT_MISSING_OR_CORRUPT',
      'Snapshot directory does not exist',
      false,
    );
  }

  const typeRes = await execGit(['-C', bareRepoPath, 'cat-file', '-t', commitSha], execOptions);
  if (typeRes.stdout.trim() !== 'commit') {
    throw new SnapshotSnippetHydrationError(
      'SNAPSHOT_MISSING_OR_CORRUPT',
      'Pinned commit object is not a Git commit',
      false,
    );
  }

  const revRes = await execGit(
    ['-C', bareRepoPath, 'rev-parse', '--verify', '--quiet', `${commitSha}^{commit}`],
    execOptions,
  );
  if (revRes.stdout.trim().toLowerCase() !== commitSha) {
    throw new SnapshotSnippetHydrationError(
      'SNAPSHOT_MISSING_OR_CORRUPT',
      'Snapshot commit verification did not match pinned commit SHA',
      false,
    );
  }
}

function splitPreservingLines(content: string): string[] {
  if (content.length === 0) return [];
  const rawLines = content.split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  return rawLines;
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  let end = 0;
  let bytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) {
      break;
    }
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end);
}

function joinLinesWithByteLimit(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  maxBytes: number,
): { startLine: number; endLine: number; content: string; truncated: boolean } {
  const slice = lines.slice(startLine - 1, endLine);
  let curEnd = endLine;
  while (slice.length > 1) {
    const candidate = slice.join('\n');
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      return {
        startLine,
        endLine: curEnd,
        content: candidate,
        truncated: curEnd < endLine,
      };
    }
    slice.pop();
    curEnd -= 1;
  }

  const single = slice[0] ?? '';
  if (Buffer.byteLength(single, 'utf8') <= maxBytes) {
    return {
      startLine,
      endLine: curEnd,
      content: single,
      truncated: curEnd < endLine,
    };
  }

  return {
    startLine,
    endLine: startLine,
    content: truncateUtf8Safe(single, maxBytes),
    truncated: true,
  };
}

interface RawWindow {
  filePath: string;
  objectSha: string;
  startLine: number;
  endLine: number;
  requestingAliases: EvidenceItemAlias[];
  lowestAliasIndex: number;
}

/**
 * Hydrates bounded, deterministic source-code snippets from the investigation's
 * exact pinned Git snapshot without modifying or sanitizing source content.
 */
export async function hydrateSnapshotSnippets(
  input: HydrateSnapshotSnippetsInput,
  deps: SnapshotSnippetHydrationDeps = {},
): Promise<SnapshotSnippetHydrationResult> {
  throwIfAborted(input.signal);

  if (typeof input.runId !== 'string' || input.runId.trim().length === 0) {
    throw new SnapshotSnippetHydrationError(
      'INVALID_HYDRATION_INPUT',
      'runId must be a non-empty identifier',
      false,
    );
  }
  if (
    typeof input.snapshotStorageDir !== 'string' ||
    input.snapshotStorageDir.trim().length === 0
  ) {
    throw new SnapshotSnippetHydrationError(
      'INVALID_HYDRATION_INPUT',
      'snapshotStorageDir must be a non-empty path',
      false,
    );
  }

  const budgets = validateBudgets(input.budgets);
  const { scope, selection, signal } = input;

  if (!COMMIT_SHA_REGEX.test(scope.commitSha)) {
    throw new SnapshotSnippetHydrationError(
      'SNAPSHOT_MISSING_OR_CORRUPT',
      'Pinned commitSha is not a valid 40-character SHA-1 digest',
      false,
    );
  }

  let expectedStorageKey: string;
  let bareRepoPath: string;
  try {
    expectedStorageKey = buildSnapshotStorageKey(scope.repositoryId, scope.commitSha);
    if (scope.snapshotStorageKey !== expectedStorageKey) {
      throw new SnapshotSnippetHydrationError(
        'INVALID_STORAGE_KEY',
        'Snapshot storage key does not match pinned repository and commit SHA',
        false,
      );
    }
    bareRepoPath = resolveSnapshotPath(input.snapshotStorageDir, scope.snapshotStorageKey);
  } catch (err) {
    classifyGitError(err);
  }

  const verifySnapshot = deps.verifySnapshot ?? defaultVerifySnapshot;
  try {
    await verifySnapshot(bareRepoPath, scope.commitSha, {
      timeoutMs: budgets.blobReadTimeoutMs,
      maxOutputBytes: 4_096,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    classifyGitError(err);
  }

  throwIfAborted(signal);

  // Build candidate file map from selected evidence items
  const eligibleFilesByPath = new Map<string, HypothesisInventoryFileRecord>();
  for (const file of scope.eligibleFiles) {
    const normalized = normalizeRepoRelativePath(file.path);
    eligibleFilesByPath.set(normalized, file);
  }

  const candidatesByPath = new Map<
    string,
    { filePath: string; lowestAliasIndex: number; requestingAliases: EvidenceItemAlias[] }
  >();
  for (const item of selection.items) {
    if (!item.filePath) continue;
    const normalizedPath = normalizeRepoRelativePath(item.filePath);
    const aliasIdx = parseAliasIndex(item.alias);
    const existing = candidatesByPath.get(normalizedPath);
    if (!existing) {
      candidatesByPath.set(normalizedPath, {
        filePath: normalizedPath,
        lowestAliasIndex: aliasIdx,
        requestingAliases: [item.alias],
      });
    } else {
      if (aliasIdx < existing.lowestAliasIndex) {
        existing.lowestAliasIndex = aliasIdx;
      }
      if (!existing.requestingAliases.includes(item.alias)) {
        existing.requestingAliases.push(item.alias);
      }
    }
  }

  const orderedCandidates = Array.from(candidatesByPath.values()).sort((a, b) => {
    const aliasDiff = a.lowestAliasIndex - b.lowestAliasIndex;
    if (aliasDiff !== 0) return aliasDiff;
    return compareLex(a.filePath, b.filePath);
  });

  const omissions: HydratedSnippetOmission[] = [];
  const admittedFiles: Array<{
    filePath: string;
    inventoryFile: HypothesisInventoryFileRecord;
    requestingAliases: EvidenceItemAlias[];
  }> = [];
  let plannedBlobBytes = 0;

  for (const candidate of orderedCandidates) {
    const invFile = eligibleFilesByPath.get(candidate.filePath);
    if (!invFile || !invFile.included) {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'EXCLUDED_OR_NOT_IN_INVENTORY',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    if (invFile.objectType !== 'BLOB') {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'NON_BLOB_INVENTORY_ENTRY',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    if (invFile.category === 'BINARY') {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'BINARY_FILE',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    if (invFile.sizeBytes !== null && invFile.sizeBytes > budgets.maxBlobBytes) {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'BLOB_TOO_LARGE_INVENTORY',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    if (admittedFiles.length >= budgets.maxFiles) {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'MAX_FILES_EXCEEDED',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    const knownSize = invFile.sizeBytes ?? 0;
    if (plannedBlobBytes + knownSize > budgets.maxTotalBlobBytes) {
      omissions.push({
        filePath: candidate.filePath,
        reason: 'MAX_TOTAL_BLOB_BYTES_EXCEEDED',
        requestingAliases: [...candidate.requestingAliases],
      });
      continue;
    }
    plannedBlobBytes += knownSize;
    admittedFiles.push({
      filePath: candidate.filePath,
      inventoryFile: invFile,
      requestingAliases: [...candidate.requestingAliases],
    });
  }

  // Deduplicate objectShas in deterministic admitted order
  const uniqueShas: string[] = [];
  const seenShas = new Set<string>();
  for (const f of admittedFiles) {
    if (!seenShas.has(f.inventoryFile.objectSha)) {
      seenShas.add(f.inventoryFile.objectSha);
      uniqueShas.push(f.inventoryFile.objectSha);
    }
  }

  const readBlobs = deps.readBlobs ?? readGitBlobsBatch;
  const blobsBySha = new Map<string, GitBlobEntry>();
  const invalidUtf8Shas = new Set<string>();
  const exceededBudgetShas = new Set<string>();
  const hasUnknownSizeFile = admittedFiles.some((f) => f.inventoryFile.sizeBytes === null);

  if (uniqueShas.length > 0) {
    throwIfAborted(signal);
    try {
      const entries = await readBlobs({
        repoPath: bareRepoPath,
        objectShas: uniqueShas,
        maxBlobBytes: budgets.maxBlobBytes,
        maxTotalBytes: budgets.maxTotalBlobBytes,
        timeoutMs: budgets.blobReadTimeoutMs,
        ...(signal ? { signal } : {}),
      });
      if (entries.length !== uniqueShas.length) {
        throw new SnapshotSnippetHydrationError(
          'BATCH_ORDER_MISMATCH',
          'Git blob batch returned unexpected entry count',
          false,
        );
      }
      for (let i = 0; i < uniqueShas.length; i += 1) {
        const expectedSha = uniqueShas[i]!;
        const entry = entries[i]!;
        if (entry.objectSha !== expectedSha) {
          throw new SnapshotSnippetHydrationError(
            'OBJECT_SHA_MISMATCH',
            'Returned Git blob object SHA did not match expected inventory SHA',
            false,
          );
        }
        blobsBySha.set(expectedSha, entry);
      }
    } catch (err) {
      const isInvalidUtf8 =
        err instanceof GitExecutionError && err.code === 'GIT_BLOB_INVALID_UTF8';
      const isBatchBytesExceededWithUnknown =
        err instanceof GitExecutionError &&
        err.code === 'GIT_BATCH_TOTAL_BYTES_EXCEEDED' &&
        hasUnknownSizeFile;

      if (isInvalidUtf8 || isBatchBytesExceededWithUnknown) {
        // Isolate invalid UTF-8 or unknown-size total-byte budget overflows in deterministic order
        let actualBytesUsed = 0;
        for (const sha of uniqueShas) {
          throwIfAborted(signal);
          const matchingFiles = admittedFiles.filter((f) => f.inventoryFile.objectSha === sha);
          const allKnownSizes = matchingFiles.every((f) => f.inventoryFile.sizeBytes !== null);
          const knownSize = matchingFiles.find((f) => f.inventoryFile.sizeBytes !== null)
            ?.inventoryFile.sizeBytes;
          const remainingBudget = budgets.maxTotalBlobBytes - actualBytesUsed;

          if (remainingBudget <= 0 || (knownSize != null && knownSize > remainingBudget)) {
            exceededBudgetShas.add(sha);
            continue;
          }

          try {
            const single = await readBlobs({
              repoPath: bareRepoPath,
              objectShas: [sha],
              maxBlobBytes: budgets.maxBlobBytes,
              maxTotalBytes: remainingBudget,
              timeoutMs: budgets.blobReadTimeoutMs,
              ...(signal ? { signal } : {}),
            });
            if (single.length !== 1 || single[0]!.objectSha !== sha) {
              throw new SnapshotSnippetHydrationError(
                'OBJECT_SHA_MISMATCH',
                'Returned Git blob object SHA did not match expected inventory SHA',
                false,
              );
            }
            const entry = single[0]!;
            if (knownSize != null && entry.sizeBytes !== knownSize) {
              throw new SnapshotSnippetHydrationError(
                'BLOB_SIZE_MISMATCH',
                'Read-time Git blob size does not match inventory metadata',
                false,
              );
            }
            actualBytesUsed += entry.sizeBytes;
            blobsBySha.set(sha, entry);
          } catch (singleErr) {
            if (
              singleErr instanceof GitExecutionError &&
              singleErr.code === 'GIT_BLOB_INVALID_UTF8'
            ) {
              invalidUtf8Shas.add(sha);
            } else if (
              singleErr instanceof GitExecutionError &&
              singleErr.code === 'GIT_BATCH_TOTAL_BYTES_EXCEEDED'
            ) {
              if (allKnownSizes) {
                throw new SnapshotSnippetHydrationError(
                  'BLOB_SIZE_MISMATCH',
                  'Read-time Git blob size exceeded known inventory size and budget',
                  false,
                );
              }
              exceededBudgetShas.add(sha);
            } else {
              classifyGitError(singleErr);
            }
          }
        }
      } else {
        classifyGitError(err);
      }
    }
  }

  let blobBytesRead = 0;
  const countedShas = new Set<string>();
  const linesByPath = new Map<string, { objectSha: string; lines: string[] }>();
  let extraTruncation = false;

  for (const admitted of admittedFiles) {
    const { filePath, inventoryFile, requestingAliases } = admitted;
    if (exceededBudgetShas.has(inventoryFile.objectSha)) {
      omissions.push({
        filePath,
        reason: 'MAX_TOTAL_BLOB_BYTES_EXCEEDED',
        requestingAliases,
      });
      continue;
    }
    if (invalidUtf8Shas.has(inventoryFile.objectSha)) {
      omissions.push({
        filePath,
        reason: 'INVALID_UTF8',
        requestingAliases,
      });
      continue;
    }

    const entry = blobsBySha.get(inventoryFile.objectSha);
    if (!entry) {
      throw new SnapshotSnippetHydrationError(
        'GIT_BLOB_MISSING',
        'Admitted Git blob missing from read results',
        false,
      );
    }
    if (inventoryFile.sizeBytes !== null && entry.sizeBytes !== inventoryFile.sizeBytes) {
      throw new SnapshotSnippetHydrationError(
        'BLOB_SIZE_MISMATCH',
        'Read-time Git blob size does not match inventory metadata',
        false,
      );
    }

    if (!countedShas.has(entry.objectSha)) {
      countedShas.add(entry.objectSha);
      blobBytesRead += entry.sizeBytes;
    }

    if (entry.content.includes('\0')) {
      omissions.push({
        filePath,
        reason: 'BINARY_CONTENT',
        requestingAliases,
      });
      continue;
    }

    const lines = splitPreservingLines(entry.content);
    if (lines.length === 0) {
      omissions.push({
        filePath,
        reason: 'EMPTY_FILE',
        requestingAliases,
      });
      continue;
    }

    linesByPath.set(filePath, { objectSha: inventoryFile.objectSha, lines });
  }

  // Build raw windows from selected evidence items for hydrated files
  const rawWindows: RawWindow[] = [];
  for (const item of selection.items) {
    if (!item.filePath) continue;
    const normalizedPath = normalizeRepoRelativePath(item.filePath);
    const fileData = linesByPath.get(normalizedPath);
    if (!fileData) continue;

    const totalLines = fileData.lines.length;
    let startLine = 1;
    let endLine = Math.min(totalLines, budgets.fileDefaultMaxLines);

    if (item.itemKind === 'SYMBOL' && item.symbolId) {
      const sym = scope.symbolsById[item.symbolId];
      if (sym) {
        startLine = Math.max(1, sym.startLine - budgets.symbolContextLines);
        endLine = Math.min(totalLines, sym.endLine + budgets.symbolContextLines);
      }
    } else if (item.itemKind === 'DIAGNOSTIC' && item.diagnosticId) {
      const diag = scope.diagnosticsById[item.diagnosticId];
      if (diag && diag.startLine !== null) {
        startLine = Math.max(1, diag.startLine - budgets.diagnosticContextLines);
        endLine = Math.min(totalLines, diag.startLine + budgets.diagnosticContextLines);
      }
    }

    if (startLine > totalLines) {
      startLine = Math.max(1, totalLines - budgets.maxLinesPerSnippet + 1);
      endLine = totalLines;
      extraTruncation = true;
    }
    if (endLine - startLine + 1 > budgets.maxLinesPerSnippet) {
      endLine = startLine + budgets.maxLinesPerSnippet - 1;
      extraTruncation = true;
      omissions.push({
        filePath: normalizedPath,
        reason: 'WINDOW_LINE_LIMIT',
        requestingAliases: [item.alias],
      });
    }

    rawWindows.push({
      filePath: normalizedPath,
      objectSha: fileData.objectSha,
      startLine,
      endLine,
      requestingAliases: [item.alias],
      lowestAliasIndex: parseAliasIndex(item.alias),
    });
  }

  rawWindows.sort((a, b) => {
    const pathDiff = compareLex(a.filePath, b.filePath);
    if (pathDiff !== 0) return pathDiff;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    if (a.endLine !== b.endLine) return a.endLine - b.endLine;
    return a.lowestAliasIndex - b.lowestAliasIndex;
  });

  // Merge overlapping or adjacent windows when within line and byte limits
  const mergedWindows: RawWindow[] = [];
  for (const win of rawWindows) {
    const prev = mergedWindows[mergedWindows.length - 1];
    if (!prev || prev.filePath !== win.filePath) {
      mergedWindows.push({
        ...win,
        requestingAliases: [...win.requestingAliases],
      });
      continue;
    }

    if (prev.startLine === win.startLine && prev.endLine === win.endLine) {
      for (const a of win.requestingAliases) {
        if (!prev.requestingAliases.includes(a)) {
          prev.requestingAliases.push(a);
        }
      }
      prev.requestingAliases.sort((a, b) => parseAliasIndex(a) - parseAliasIndex(b));
      continue;
    }

    if (win.startLine <= prev.endLine + 1) {
      const candidateStart = prev.startLine;
      const candidateEnd = Math.max(prev.endLine, win.endLine);
      const lineCount = candidateEnd - candidateStart + 1;
      if (lineCount <= budgets.maxLinesPerSnippet) {
        const fileData = linesByPath.get(win.filePath)!;
        const candidateText = fileData.lines.slice(candidateStart - 1, candidateEnd).join('\n');
        if (Buffer.byteLength(candidateText, 'utf8') <= budgets.maxBytesPerSnippet) {
          prev.endLine = candidateEnd;
          for (const a of win.requestingAliases) {
            if (!prev.requestingAliases.includes(a)) {
              prev.requestingAliases.push(a);
            }
          }
          prev.requestingAliases.sort((a, b) => parseAliasIndex(a) - parseAliasIndex(b));
          continue;
        }
      }
    }

    mergedWindows.push({
      ...win,
      requestingAliases: [...win.requestingAliases],
    });
  }

  // Enforce per-snippet UTF-8 byte limit and final ordering
  const boundedWindows = mergedWindows
    .map((win) => {
      const fileData = linesByPath.get(win.filePath)!;
      const bounded = joinLinesWithByteLimit(
        fileData.lines,
        win.startLine,
        win.endLine,
        budgets.maxBytesPerSnippet,
      );
      if (bounded.truncated) {
        extraTruncation = true;
        omissions.push({
          filePath: win.filePath,
          reason: 'SNIPPET_BYTE_LIMIT',
          requestingAliases: [...win.requestingAliases],
        });
      }
      return {
        filePath: win.filePath,
        objectSha: win.objectSha,
        startLine: bounded.startLine,
        endLine: bounded.endLine,
        content: bounded.content,
        byteLength: Buffer.byteLength(bounded.content, 'utf8'),
        requestingAliases: [...win.requestingAliases].sort(
          (a, b) => parseAliasIndex(a) - parseAliasIndex(b),
        ),
      };
    })
    .sort((a, b) => {
      const pathDiff = compareLex(a.filePath, b.filePath);
      if (pathDiff !== 0) return pathDiff;
      if (a.startLine !== b.startLine) return a.startLine - b.startLine;
      return a.endLine - b.endLine;
    });

  // Enforce total snippet byte budget and assign S1..Sk
  const snippets: HydratedSourceSnippet[] = [];
  let totalSnippetBytes = 0;

  for (const win of boundedWindows) {
    if (totalSnippetBytes + win.byteLength > budgets.maxTotalSnippetBytes) {
      extraTruncation = true;
      omissions.push({
        filePath: win.filePath,
        reason: 'MAX_TOTAL_SNIPPET_BYTES_EXCEEDED',
        requestingAliases: [...win.requestingAliases],
      });
      continue;
    }

    totalSnippetBytes += win.byteLength;
    const alias = `S${snippets.length + 1}` as HypothesisSnippetAlias;
    const snippetKey = sha256Hex(
      canonicalJsonStringify([
        input.runId,
        win.filePath,
        win.objectSha,
        win.startLine,
        win.endLine,
      ]),
    );
    const snippetSha256 = sha256Hex(Buffer.from(win.content, 'utf8'));

    snippets.push({
      alias,
      snippetKey,
      snippetSha256,
      filePath: win.filePath,
      objectSha: win.objectSha,
      commitSha: scope.commitSha,
      startLine: win.startLine,
      endLine: win.endLine,
      byteLength: win.byteLength,
      content: win.content,
      requestingAliases: win.requestingAliases,
    });
  }

  const omissionReasons = Array.from(new Set(omissions.map((o) => o.reason))).sort(compareLex);

  return {
    snippets,
    totalSnippetBytes,
    blobBytesRead,
    admittedFileCount: linesByPath.size,
    snippetTruncated: omissions.length > 0 || extraTruncation,
    omissions,
    omissionReasons,
  };
}
