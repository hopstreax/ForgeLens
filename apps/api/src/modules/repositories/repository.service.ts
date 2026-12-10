import type { RegisterRepositoryRequest, RepositoryDto } from '@forgelens/contracts';
import type { PrismaClient } from '@forgelens/database';
import { AppError } from '../../errors.js';
import { parseAndNormalizeRepositoryUrl, RepositoryUrlValidationError } from './repo-url.js';

export interface RepositoryRecord {
  id: string;
  canonicalUrl: string;
  provider: 'GITHUB' | 'GITLAB' | 'BITBUCKET' | 'GENERIC_GIT';
  owner: string;
  name: string;
  defaultBranch: string | null;
  status: 'ACTIVE' | 'ARCHIVED' | 'ERROR';
  createdAt: Date;
  updatedAt: Date;
}

export interface RegisterRepositoryResult {
  repository: RepositoryDto;
  created: boolean;
}

export interface ListRepositoriesResult {
  items: RepositoryDto[];
  total: number;
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

export function toRepositoryDto(record: RepositoryRecord): RepositoryDto {
  return {
    id: record.id,
    canonicalUrl: record.canonicalUrl,
    provider: record.provider,
    owner: record.owner,
    name: record.name,
    defaultBranch: record.defaultBranch,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * Registers a repository from a validated, canonicalized URL or returns the
 * existing record if an equivalent canonical repository is already registered.
 * Handles concurrent P2002 unique-constraint races safely.
 */
export async function registerRepository(
  prisma: PrismaClient,
  input: RegisterRepositoryRequest,
): Promise<RegisterRepositoryResult> {
  let identity;
  try {
    identity = parseAndNormalizeRepositoryUrl(input.url, input.provider);
  } catch (err) {
    if (err instanceof RepositoryUrlValidationError) {
      throw new AppError(400, err.code, err.message);
    }
    throw err;
  }

  const existing = await prisma.repository.findUnique({
    where: { canonicalUrl: identity.canonicalUrl },
  });
  if (existing) {
    return { repository: toRepositoryDto(existing), created: false };
  }

  try {
    const created = await prisma.repository.create({
      data: {
        canonicalUrl: identity.canonicalUrl,
        provider: identity.provider,
        owner: identity.owner,
        name: identity.name,
        defaultBranch: input.defaultBranch ?? null,
        status: 'ACTIVE',
      },
    });
    return { repository: toRepositoryDto(created), created: true };
  } catch (err) {
    if (isPrismaUniqueConstraintError(err)) {
      const raced =
        (await prisma.repository.findUnique({
          where: { canonicalUrl: identity.canonicalUrl },
        })) ??
        (await prisma.repository.findUnique({
          where: {
            provider_owner_name: {
              provider: identity.provider,
              owner: identity.owner,
              name: identity.name,
            },
          },
        }));

      if (raced) {
        return { repository: toRepositoryDto(raced), created: false };
      }
    }
    throw err;
  }
}

export async function getRepositoryById(prisma: PrismaClient, id: string): Promise<RepositoryDto> {
  const repository = await prisma.repository.findUnique({ where: { id } });
  if (!repository) {
    throw new AppError(404, 'REPOSITORY_NOT_FOUND', `Repository ${id} was not found`);
  }
  return toRepositoryDto(repository);
}

export async function listRepositories(
  prisma: PrismaClient,
  options: { limit: number; offset: number },
): Promise<ListRepositoriesResult> {
  const [items, total] = await Promise.all([
    prisma.repository.findMany({
      orderBy: { createdAt: 'desc' },
      take: options.limit,
      skip: options.offset,
    }),
    prisma.repository.count(),
  ]);

  return {
    items: items.map(toRepositoryDto),
    total,
  };
}
