import type { RepositoryProvider } from '@forgelens/contracts';

export const SUPPORTED_REPOSITORY_HOSTS = {
  'github.com': 'GITHUB',
} as const satisfies Record<string, RepositoryProvider>;

const GITHUB_OWNER_REGEX = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO_NAME_REGEX = /^[a-zA-Z0-9._-]+$/;

export class RepositoryUrlValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RepositoryUrlValidationError';
    this.code = code;
  }
}

export interface NormalizedRepositoryIdentity {
  canonicalUrl: string;
  provider: RepositoryProvider;
  owner: string;
  name: string;
}

/**
 * Validates and canonicalizes a submitted Git repository URL without making
 * any network requests. Currently supports HTTPS GitHub repository URLs only.
 */
export function parseAndNormalizeRepositoryUrl(
  rawUrl: string,
  expectedProvider?: RepositoryProvider,
): NormalizedRepositoryIdentity {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new RepositoryUrlValidationError('INVALID_REPOSITORY_URL', 'Repository URL is required');
  }

  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new RepositoryUrlValidationError(
      'INVALID_REPOSITORY_URL',
      'Repository URL must not contain query parameters or fragments',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RepositoryUrlValidationError('INVALID_REPOSITORY_URL', 'Malformed repository URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new RepositoryUrlValidationError('UNSUPPORTED_PROTOCOL', 'Repository URL must use HTTPS');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new RepositoryUrlValidationError(
      'EMBEDDED_CREDENTIALS_NOT_ALLOWED',
      'Repository URL must not contain embedded credentials',
    );
  }

  if (parsed.port !== '') {
    throw new RepositoryUrlValidationError(
      'UNSUPPORTED_PORT',
      'Repository URL must not specify a custom port',
    );
  }

  const host = parsed.hostname.toLowerCase();
  const hostProvider =
    host in SUPPORTED_REPOSITORY_HOSTS
      ? SUPPORTED_REPOSITORY_HOSTS[host as keyof typeof SUPPORTED_REPOSITORY_HOSTS]
      : undefined;

  if (!hostProvider) {
    if (expectedProvider && expectedProvider !== 'GITHUB') {
      throw new RepositoryUrlValidationError(
        'UNSUPPORTED_PROVIDER',
        `Unsupported repository provider: ${expectedProvider}`,
      );
    }
    throw new RepositoryUrlValidationError(
      'UNSUPPORTED_HOST',
      `Unsupported repository host: ${host}`,
    );
  }

  if (expectedProvider && expectedProvider !== hostProvider) {
    throw new RepositoryUrlValidationError(
      'PROVIDER_HOST_MISMATCH',
      `Provider ${expectedProvider} does not match host ${host}`,
    );
  }

  const withoutTrailingSlash = parsed.pathname.endsWith('/')
    ? parsed.pathname.slice(0, -1)
    : parsed.pathname;

  const segments = withoutTrailingSlash.split('/').filter((segment) => segment.length > 0);
  // Also reject consecutive slashes like https://github.com/owner//repo
  const rawSegments = withoutTrailingSlash.slice(1).split('/');
  if (segments.length !== 2 || rawSegments.length !== 2) {
    throw new RepositoryUrlValidationError(
      'INVALID_REPOSITORY_PATH',
      'Repository URL path must be in the form /<owner>/<repository>',
    );
  }

  const rawOwner = segments[0]!;
  const rawNameSegment = segments[1]!;
  const rawName = rawNameSegment.toLowerCase().endsWith('.git')
    ? rawNameSegment.slice(0, -4)
    : rawNameSegment;

  if (
    !GITHUB_OWNER_REGEX.test(rawOwner) ||
    !GITHUB_REPO_NAME_REGEX.test(rawName) ||
    rawName === '.' ||
    rawName === '..' ||
    rawName.toLowerCase().endsWith('.git')
  ) {
    throw new RepositoryUrlValidationError(
      'INVALID_REPOSITORY_PATH',
      'Repository owner or name contains invalid characters',
    );
  }

  const owner = rawOwner.toLowerCase();
  const name = rawName.toLowerCase();

  return {
    canonicalUrl: `https://${host}/${owner}/${name}`,
    provider: hostProvider,
    owner,
    name,
  };
}
