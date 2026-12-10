import { COMMIT_SHA_REGEX } from '@forgelens/contracts';
import { execGit, GitExecutionError, type GitExecOptions } from './git-exec.js';

export type ResolvedRefType = 'branch' | 'tag' | 'commit';

export interface ResolvedGitRef {
  commitSha: string;
  refType: ResolvedRefType;
  resolvedRef: string;
}

const DISALLOWED_REF_SUBSTRINGS = ['..', '@{', '\\', '~', '^', ':', '*', '?', '['];

/**
 * Validates user-supplied requestedRef against Git option injection and
 * revision-expression syntax. Never passed directly as a git CLI argument.
 */
export function validateRequestedRefForResolution(requestedRef: string): string {
  for (let i = 0; i < requestedRef.length; i += 1) {
    const code = requestedRef.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new GitExecutionError(
        'INVALID_REF',
        'Requested ref contains control characters',
        false,
      );
    }
  }
  const trimmed = requestedRef.trim();
  if (trimmed.length === 0 || trimmed.length > 255) {
    throw new GitExecutionError('INVALID_REF', 'Requested ref must be 1..255 characters', false);
  }
  if (trimmed.startsWith('-') || trimmed.startsWith('/') || trimmed.endsWith('/')) {
    throw new GitExecutionError(
      'INVALID_REF',
      'Requested ref cannot start with "-" or "/" or end with "/"',
      false,
    );
  }
  if (/\s/.test(trimmed)) {
    throw new GitExecutionError('INVALID_REF', 'Requested ref must not contain whitespace', false);
  }
  for (const seq of DISALLOWED_REF_SUBSTRINGS) {
    if (trimmed.includes(seq)) {
      throw new GitExecutionError(
        'INVALID_REF',
        `Requested ref contains disallowed sequence "${seq}"`,
        false,
      );
    }
  }
  return trimmed;
}

export interface AdvertisedRefMap {
  heads: Map<string, string>;
  tags: Map<string, string>;
  peeledTags: Map<string, string>;
}

/**
 * Parses `git ls-remote --heads --tags` output into exact branch, lightweight tag,
 * and peeled annotated tag maps.
 */
export function parseLsRemoteOutput(stdout: string): AdvertisedRefMap {
  const heads = new Map<string, string>();
  const tags = new Map<string, string>();
  const peeledTags = new Map<string, string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) continue;

    const sha = line.slice(0, tabIdx).trim().toLowerCase();
    const refName = line.slice(tabIdx + 1).trim();
    if (!COMMIT_SHA_REGEX.test(sha)) continue;

    if (refName.startsWith('refs/heads/')) {
      heads.set(refName.slice('refs/heads/'.length), sha);
    } else if (refName.startsWith('refs/tags/')) {
      const tagPart = refName.slice('refs/tags/'.length);
      if (tagPart.endsWith('^{}')) {
        peeledTags.set(tagPart.slice(0, -3), sha);
      } else {
        tags.set(tagPart, sha);
      }
    }
  }

  return { heads, tags, peeledTags };
}

/**
 * Resolves a requested branch, tag, or commit SHA against advertised remote refs
 * without passing untrusted ref strings into `git` CLI arguments.
 */
export async function resolveGitRef(
  remoteUrl: string,
  requestedRef: string,
  execOptions: GitExecOptions,
): Promise<ResolvedGitRef> {
  const cleanRef = validateRequestedRefForResolution(requestedRef);

  // Never pass cleanRef as an argument to `git ls-remote`: enumerate --heads --tags only.
  const { stdout } = await execGit(
    ['ls-remote', '--heads', '--tags', '--', remoteUrl],
    execOptions,
  );
  const { heads, tags, peeledTags } = parseLsRemoteOutput(stdout);

  // Support explicit full ref prefixes if client passed refs/heads/X or refs/tags/X
  if (cleanRef.startsWith('refs/heads/')) {
    const branchName = cleanRef.slice('refs/heads/'.length);
    const sha = heads.get(branchName);
    if (!sha) {
      throw new GitExecutionError('REF_NOT_FOUND', `Branch ref ${cleanRef} was not found`, false);
    }
    return { commitSha: sha, refType: 'branch', resolvedRef: cleanRef };
  }

  if (cleanRef.startsWith('refs/tags/')) {
    const tagName = cleanRef.slice('refs/tags/'.length);
    const sha = peeledTags.get(tagName) ?? tags.get(tagName);
    if (!sha) {
      throw new GitExecutionError('REF_NOT_FOUND', `Tag ref ${cleanRef} was not found`, false);
    }
    return { commitSha: sha, refType: 'tag', resolvedRef: cleanRef };
  }

  const branchSha = heads.get(cleanRef);
  const tagSha = peeledTags.get(cleanRef) ?? tags.get(cleanRef);

  if (branchSha && tagSha) {
    throw new GitExecutionError(
      'AMBIGUOUS_REF',
      `Reference "${cleanRef}" matches both a branch and a tag; specify refs/heads/${cleanRef} or refs/tags/${cleanRef}`,
      false,
    );
  }

  if (branchSha) {
    return { commitSha: branchSha, refType: 'branch', resolvedRef: `refs/heads/${cleanRef}` };
  }

  if (tagSha) {
    return { commitSha: tagSha, refType: 'tag', resolvedRef: `refs/tags/${cleanRef}` };
  }

  if (COMMIT_SHA_REGEX.test(cleanRef)) {
    return { commitSha: cleanRef, refType: 'commit', resolvedRef: cleanRef };
  }

  throw new GitExecutionError(
    'REF_NOT_FOUND',
    `Reference "${cleanRef}" was not found on remote repository`,
    false,
  );
}
