import { createHash } from 'node:crypto';
import type { SemanticResourceLimits, SupportedSourceLanguage } from '@forgelens/contracts';
import { type GitBlobEntry, readGitBlobsBatch } from '../indexing/git-blob-reader.js';
import { normalizeRepoRelativePath } from './path-utils.js';
import type { PlannedSemanticProject, SemanticConfigFileInput } from './project-planner.js';

export interface LoadedSemanticSourceFile {
  path: string;
  objectSha: string;
  language: SupportedSourceLanguage;
  content: string;
  byteLength: number;
}

export interface LoadedSemanticProjectSnapshot {
  projectKey: string;
  configPath: string | null;
  semanticVersionHash: string;
  inputDigest: string;
  sourceFiles: LoadedSemanticSourceFile[];
  configFiles: SemanticConfigFileInput[];
  totalBytes: number;
}

export class SemanticSnapshotLimitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SemanticSnapshotLimitError';
    this.code = code;
  }
}

export type ReadBlobsFn = (options: {
  repoPath: string;
  objectShas: readonly string[];
  maxBlobBytes: number;
  maxTotalBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}) => Promise<GitBlobEntry[]>;

export function computeSemanticProjectInputDigest(input: {
  semanticVersionHash: string;
  limits: SemanticResourceLimits;
  sourceFiles: ReadonlyArray<{
    path: string;
    objectSha: string;
    language: SupportedSourceLanguage;
  }>;
  configFiles: ReadonlyArray<{ path: string; objectSha: string }>;
}): string {
  const sortedSources = [...input.sourceFiles]
    .map((f) => [f.path, f.objectSha, f.language] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1].localeCompare(b[1])));

  const sortedConfigs = [...input.configFiles]
    .map((c) => [c.path, c.objectSha] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1].localeCompare(b[1])));

  const canonical = JSON.stringify([
    input.semanticVersionHash,
    [
      input.limits.maxFilesPerProject,
      input.limits.maxProjectBytes,
      input.limits.maxFileBytes,
      input.limits.projectTimeoutMs,
      input.limits.maxOldSpaceMb,
      input.limits.maxStdoutBytes,
      input.limits.maxStderrBytes,
      input.limits.maxEdgesPerFile,
    ],
    sortedSources,
    sortedConfigs,
  ]);

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Loads verified Git blobs for a single planned semantic project in deterministic path order,
 * enforcing project-level file count, per-file byte, and aggregate byte limits BEFORE
 * spawning any Node.js TypeScript Compiler subprocess.
 */
export async function loadSemanticProjectSnapshot(options: {
  project: PlannedSemanticProject;
  bareRepoPath: string;
  semanticVersionHash: string;
  limits: SemanticResourceLimits;
  signal?: AbortSignal;
  readBlobs?: ReadBlobsFn;
}): Promise<LoadedSemanticProjectSnapshot> {
  const { project, limits } = options;
  const readBlobs = options.readBlobs ?? readGitBlobsBatch;

  if (project.sourceFiles.length > limits.maxFilesPerProject) {
    throw new SemanticSnapshotLimitError(
      'SEMANTIC_PROJECT_TOO_MANY_FILES',
      `Project '${project.projectKey}' has ${project.sourceFiles.length} source files exceeding limit ${limits.maxFilesPerProject}`,
    );
  }

  const seenPaths = new Set<string>();
  const sortedSources = [...project.sourceFiles]
    .map((f) => ({ ...f, path: normalizeRepoRelativePath(f.path) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  for (const sf of sortedSources) {
    if (seenPaths.has(sf.path)) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_DUPLICATE_PATH',
        `Duplicate source path '${sf.path}' in project '${project.projectKey}'`,
      );
    }
    seenPaths.add(sf.path);
    if (sf.sizeBytes !== null && sf.sizeBytes > limits.maxFileBytes) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_FILE_TOO_LARGE',
        `Source file '${sf.path}' size ${sf.sizeBytes} exceeds limit ${limits.maxFileBytes}`,
      );
    }
  }

  const sortedConfigs = [...project.configFiles]
    .map((c) => ({ ...c, path: normalizeRepoRelativePath(c.path) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  let configBytes = 0;
  for (const cfg of sortedConfigs) {
    if (seenPaths.has(cfg.path)) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_DUPLICATE_PATH',
        `Duplicate config path '${cfg.path}' in project '${project.projectKey}'`,
      );
    }
    seenPaths.add(cfg.path);
    const len = Buffer.byteLength(cfg.content, 'utf8');
    if (len > limits.maxFileBytes) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_FILE_TOO_LARGE',
        `Config file '${cfg.path}' size ${len} exceeds limit ${limits.maxFileBytes}`,
      );
    }
    configBytes += len;
  }

  if (configBytes > limits.maxProjectBytes) {
    throw new SemanticSnapshotLimitError(
      'SEMANTIC_PROJECT_TOO_LARGE',
      `Project '${project.projectKey}' config bytes ${configBytes} exceed limit ${limits.maxProjectBytes}`,
    );
  }

  const uniqueShas = [...new Set(sortedSources.map((f) => f.objectSha))];
  const blobMap = new Map<string, GitBlobEntry>();

  if (uniqueShas.length > 0) {
    const blobs = await readBlobs({
      repoPath: options.bareRepoPath,
      objectShas: uniqueShas,
      maxBlobBytes: limits.maxFileBytes,
      maxTotalBytes: limits.maxProjectBytes,
      timeoutMs: limits.projectTimeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    for (const blob of blobs) {
      blobMap.set(blob.objectSha, blob);
    }
  }

  const loadedSources: LoadedSemanticSourceFile[] = [];
  let totalBytes = configBytes;

  for (const sf of sortedSources) {
    const blob = blobMap.get(sf.objectSha);
    if (!blob) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_BLOB_MISSING',
        `Verified Git blob ${sf.objectSha} missing for '${sf.path}'`,
      );
    }
    if (blob.sizeBytes > limits.maxFileBytes) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_FILE_TOO_LARGE',
        `Source file '${sf.path}' blob size ${blob.sizeBytes} exceeds limit ${limits.maxFileBytes}`,
      );
    }
    totalBytes += blob.sizeBytes;
    if (totalBytes > limits.maxProjectBytes) {
      throw new SemanticSnapshotLimitError(
        'SEMANTIC_PROJECT_TOO_LARGE',
        `Project '${project.projectKey}' aggregate bytes ${totalBytes} exceed limit ${limits.maxProjectBytes}`,
      );
    }
    loadedSources.push({
      path: sf.path,
      objectSha: sf.objectSha,
      language: sf.language,
      content: blob.content,
      byteLength: blob.sizeBytes,
    });
  }

  const inputDigest = computeSemanticProjectInputDigest({
    semanticVersionHash: options.semanticVersionHash,
    limits,
    sourceFiles: loadedSources,
    configFiles: sortedConfigs,
  });

  return {
    projectKey: project.projectKey,
    configPath: project.configPath,
    semanticVersionHash: options.semanticVersionHash,
    inputDigest,
    sourceFiles: loadedSources,
    configFiles: sortedConfigs,
    totalBytes,
  };
}
