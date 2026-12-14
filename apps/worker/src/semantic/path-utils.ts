import path from 'node:path';

export const VIRTUAL_REPO_ROOT = '/__forgelens_repo__';
export const VIRTUAL_TS_LIB_ROOT = '/__forgelens_ts_lib__';
export const TRUSTED_TS_LIB_FILENAME_REGEX = /^lib(\.[a-z0-9._-]+)?\.d\.ts$/;

export class VirtualPathSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VirtualPathSecurityError';
    this.code = code;
  }
}

const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;
const URL_SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Validates that a raw path string contains no null bytes, Windows drive letters,
 * UNC prefixes, or URL schemes.
 */
export function assertSafePathSyntax(rawPath: string): string {
  if (rawPath.includes('\0')) {
    throw new VirtualPathSecurityError('VIRTUAL_PATH_NULL_BYTE', 'Path contains null byte');
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new VirtualPathSecurityError('VIRTUAL_PATH_EMPTY', 'Path must not be empty');
  }
  if (WINDOWS_DRIVE_REGEX.test(trimmed)) {
    throw new VirtualPathSecurityError(
      'VIRTUAL_PATH_DRIVE_LETTER',
      `Windows drive path rejected: ${trimmed}`,
    );
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new VirtualPathSecurityError('VIRTUAL_PATH_UNC', `UNC path rejected: ${trimmed}`);
  }
  if (URL_SCHEME_REGEX.test(trimmed)) {
    throw new VirtualPathSecurityError('VIRTUAL_PATH_URL', `URL scheme rejected: ${trimmed}`);
  }
  return trimmed.replaceAll('\\', '/');
}

/**
 * Normalizes a repository-relative path to canonical POSIX form without leading slashes
 * or '.' / '..' traversal segments. Rejects any path escaping the repository root.
 */
export function normalizeRepoRelativePath(rawPath: string): string {
  const posix = assertSafePathSyntax(rawPath);
  if (posix.startsWith('/')) {
    throw new VirtualPathSecurityError(
      'VIRTUAL_PATH_ABSOLUTE',
      `Absolute path rejected for repository-relative path: ${rawPath}`,
    );
  }
  return resolveRelativeSegments(posix, rawPath);
}

function resolveRelativeSegments(posixPath: string, originalForError: string): string {
  const stack: string[] = [];
  for (const segment of posixPath.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (stack.length === 0) {
        throw new VirtualPathSecurityError(
          'VIRTUAL_PATH_TRAVERSAL',
          `Path escapes virtual root: ${originalForError}`,
        );
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

export function toVirtualRepoPath(repoRelativePath: string): string {
  const norm = normalizeRepoRelativePath(repoRelativePath);
  return norm.length === 0 ? VIRTUAL_REPO_ROOT : `${VIRTUAL_REPO_ROOT}/${norm}`;
}

export function toVirtualTsLibPath(libFilename: string): string {
  const posix = assertSafePathSyntax(libFilename);
  if (!TRUSTED_TS_LIB_FILENAME_REGEX.test(posix)) {
    throw new VirtualPathSecurityError(
      'VIRTUAL_TS_LIB_INVALID',
      `Untrusted TypeScript library filename: ${libFilename}`,
    );
  }
  return `${VIRTUAL_TS_LIB_ROOT}/${posix}`;
}

export type ClassifiedVirtualPath =
  | { root: 'REPO'; repoPath: string; virtualPath: string }
  | { root: 'TS_LIB'; libName: string; virtualPath: string }
  | { root: 'REJECTED'; reason: string };

/**
 * Classifies any incoming compiler path strictly into one of the two approved virtual
 * roots (`/ __forgelens_repo__/` or `/__forgelens_ts_lib__/`) or rejects it.
 * Relative paths are resolved relative to `VIRTUAL_REPO_ROOT`.
 */
export function classifyVirtualPath(rawPath: string): ClassifiedVirtualPath {
  let posix: string;
  try {
    posix = assertSafePathSyntax(rawPath);
  } catch (err) {
    return {
      root: 'REJECTED',
      reason: err instanceof Error ? err.message : 'Invalid path syntax',
    };
  }

  if (posix === VIRTUAL_REPO_ROOT || posix.startsWith(`${VIRTUAL_REPO_ROOT}/`)) {
    const rest = posix.slice(VIRTUAL_REPO_ROOT.length).replace(/^\/+/, '');
    try {
      const normalized = resolveRelativeSegments(rest, rawPath);
      return {
        root: 'REPO',
        repoPath: normalized,
        virtualPath:
          normalized.length === 0 ? VIRTUAL_REPO_ROOT : `${VIRTUAL_REPO_ROOT}/${normalized}`,
      };
    } catch (err) {
      return { root: 'REJECTED', reason: (err as Error).message };
    }
  }

  if (posix === VIRTUAL_TS_LIB_ROOT || posix.startsWith(`${VIRTUAL_TS_LIB_ROOT}/`)) {
    const rest = posix.slice(VIRTUAL_TS_LIB_ROOT.length).replace(/^\/+/, '');
    try {
      const normalized = resolveRelativeSegments(rest, rawPath);
      if (normalized.length === 0) {
        return { root: 'TS_LIB', libName: '', virtualPath: VIRTUAL_TS_LIB_ROOT };
      }
      if (!TRUSTED_TS_LIB_FILENAME_REGEX.test(normalized)) {
        return {
          root: 'REJECTED',
          reason: `Disallowed path inside TS lib root: ${normalized}`,
        };
      }
      return {
        root: 'TS_LIB',
        libName: normalized,
        virtualPath: `${VIRTUAL_TS_LIB_ROOT}/${normalized}`,
      };
    } catch (err) {
      return { root: 'REJECTED', reason: (err as Error).message };
    }
  }

  if (posix.startsWith('/')) {
    return {
      root: 'REJECTED',
      reason: `Absolute path outside approved virtual roots: ${rawPath}`,
    };
  }

  // Relative path resolved against VIRTUAL_REPO_ROOT
  try {
    const normalized = resolveRelativeSegments(posix, rawPath);
    return {
      root: 'REPO',
      repoPath: normalized,
      virtualPath:
        normalized.length === 0 ? VIRTUAL_REPO_ROOT : `${VIRTUAL_REPO_ROOT}/${normalized}`,
    };
  } catch (err) {
    return { root: 'REJECTED', reason: (err as Error).message };
  }
}

/**
 * Resolves a relative `extends` or module path from a `baseFileRepoPath` strictly inside
 * the repository root. Never allows escaping above repo root.
 */
export function resolveRepoRelativeReference(baseFileRepoPath: string, targetRef: string): string {
  const baseNorm = normalizeRepoRelativePath(baseFileRepoPath);
  const posixTarget = assertSafePathSyntax(targetRef);
  if (posixTarget.startsWith('/')) {
    throw new VirtualPathSecurityError(
      'VIRTUAL_PATH_ABSOLUTE',
      `Absolute path rejected in repo reference: ${targetRef}`,
    );
  }
  const baseDir = path.posix.dirname(baseNorm);
  const joined = baseDir === '.' ? posixTarget : `${baseDir}/${posixTarget}`;
  return resolveRelativeSegments(joined, targetRef);
}
