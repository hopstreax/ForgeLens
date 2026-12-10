import path from 'node:path';
import type { InventoryExclusionReason, InventoryFileCategory } from '@forgelens/contracts';
import type { ParsedGitTreeEntry } from './tree-enumerator.js';

export interface ClassifiedInventoryEntry extends ParsedGitTreeEntry {
  language: string | null;
  category: InventoryFileCategory;
  included: boolean;
  exclusionReason: InventoryExclusionReason | null;
}

const ALWAYS_IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.turbo',
  'coverage',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'vendor',
  'third_party',
]);

// Exclude top-level build/output directories without blindly excluding e.g. `src/build/helper.ts`
const ROOT_IGNORED_DIRS = new Set(['build', 'out']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.svgz',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.7z',
  '.rar',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.mp4',
  '.mp3',
  '.wav',
  '.sqlite',
  '.db',
]);

const GENERATED_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'uv.lock',
  'poetry.lock',
  'cargo.lock',
]);

const EXTENSION_LANGUAGES: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.css': 'css',
  '.scss': 'scss',
  '.html': 'html',
  '.sql': 'sql',
  '.prisma': 'prisma',
  '.sh': 'shell',
  '.ps1': 'powershell',
};

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.css',
  '.scss',
  '.html',
  '.sql',
  '.prisma',
]);

function detectLanguage(filePath: string): string | null {
  const ext = path.posix.extname(filePath).toLowerCase();
  return EXTENSION_LANGUAGES[ext] ?? null;
}

function isGeneratedFile(filePath: string, baseLower: string): boolean {
  if (GENERATED_BASENAMES.has(baseLower)) return true;
  if (
    baseLower.endsWith('.min.js') ||
    baseLower.endsWith('.min.css') ||
    baseLower.endsWith('.bundle.js') ||
    baseLower.endsWith('.d.ts') ||
    baseLower.endsWith('.generated.ts') ||
    baseLower.endsWith('.generated.js') ||
    baseLower.endsWith('.pb.go') ||
    baseLower.endsWith('_pb2.py') ||
    baseLower.endsWith('.map')
  ) {
    return true;
  }
  const segments = filePath.split('/');
  return segments[0] === 'generated' || segments[0] === '__generated__';
}

function isTestFile(filePath: string, baseLower: string): boolean {
  if (
    /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i.test(baseLower) ||
    baseLower.startsWith('test_')
  ) {
    return true;
  }
  const segments = filePath.toLowerCase().split('/');
  return segments.some(
    (s) => s === '__tests__' || s === 'tests' || s === 'test' || s === 'e2e' || s === '__mocks__',
  );
}

function isBuildToolingFile(filePath: string, baseLower: string): boolean {
  if (
    baseLower.startsWith('dockerfile') ||
    baseLower.startsWith('docker-compose') ||
    baseLower === 'makefile' ||
    baseLower.endsWith('.sh') ||
    baseLower.endsWith('.ps1')
  ) {
    return true;
  }
  return filePath.startsWith('.github/');
}

function isConfigFile(baseLower: string): boolean {
  if (
    baseLower === 'package.json' ||
    baseLower === 'turbo.json' ||
    baseLower === 'pnpm-workspace.yaml' ||
    baseLower.startsWith('tsconfig') ||
    baseLower.startsWith('.eslintrc') ||
    baseLower.startsWith('eslint.config.') ||
    baseLower.startsWith('.prettierrc') ||
    baseLower.startsWith('prettier.config.') ||
    baseLower.startsWith('vite.config.') ||
    baseLower.startsWith('vitest.config.') ||
    baseLower.startsWith('playwright.config.') ||
    baseLower.startsWith('.env')
  ) {
    return true;
  }
  const ext = path.posix.extname(baseLower);
  return ext === '.json' || ext === '.yaml' || ext === '.yml' || ext === '.toml' || ext === '.ini';
}

function isDocumentationFile(baseLower: string): boolean {
  const ext = path.posix.extname(baseLower);
  return (
    ext === '.md' ||
    ext === '.mdx' ||
    ext === '.txt' ||
    ext === '.rst' ||
    baseLower.startsWith('readme') ||
    baseLower.startsWith('license') ||
    baseLower.startsWith('changelog')
  );
}

/**
 * Deterministically classifies a Git tree entry and applies explicit exclusion rules
 * using path and Git object metadata only (never reads file contents).
 */
export function classifyInventoryEntry(
  entry: ParsedGitTreeEntry,
  options: { maxFileBytes: number },
): ClassifiedInventoryEntry {
  const language = detectLanguage(entry.path);
  const baseLower = path.posix.basename(entry.path).toLowerCase();
  const segments = entry.path.split('/');
  const dirSegments = segments.slice(0, -1);

  if (entry.fileMode === '120000') {
    return {
      ...entry,
      language: null,
      category: 'UNKNOWN',
      included: false,
      exclusionReason: 'SYMLINK',
    };
  }

  if (entry.fileMode === '160000' || entry.objectType === 'COMMIT') {
    return {
      ...entry,
      language: null,
      category: 'VENDORED',
      included: false,
      exclusionReason: 'SUBMODULE',
    };
  }

  if (
    dirSegments.some((seg) => ALWAYS_IGNORED_SEGMENTS.has(seg)) ||
    (dirSegments.length > 0 && ROOT_IGNORED_DIRS.has(dirSegments[0]!))
  ) {
    const isVendored = dirSegments.some(
      (seg) => seg === 'node_modules' || seg === 'vendor' || seg === 'third_party',
    );
    return {
      ...entry,
      language,
      category: isVendored ? 'VENDORED' : 'BUILD_TOOLING',
      included: false,
      exclusionReason: isVendored ? 'VENDORED_FILE' : 'IGNORED_DIRECTORY',
    };
  }

  const ext = path.posix.extname(baseLower);
  if (BINARY_EXTENSIONS.has(ext)) {
    return {
      ...entry,
      language: null,
      category: 'BINARY',
      included: false,
      exclusionReason: 'BINARY_FILE',
    };
  }

  if (isGeneratedFile(entry.path, baseLower)) {
    return {
      ...entry,
      language,
      category: 'GENERATED',
      included: false,
      exclusionReason: 'GENERATED_FILE',
    };
  }

  if (entry.sizeBytes !== null && entry.sizeBytes > options.maxFileBytes) {
    return {
      ...entry,
      language,
      category: SOURCE_EXTENSIONS.has(ext) ? 'SOURCE' : 'UNKNOWN',
      included: false,
      exclusionReason: 'OVERSIZED_FILE',
    };
  }

  if (isTestFile(entry.path, baseLower)) {
    return {
      ...entry,
      language,
      category: 'TEST',
      included: true,
      exclusionReason: null,
    };
  }

  if (isBuildToolingFile(entry.path, baseLower)) {
    return {
      ...entry,
      language,
      category: 'BUILD_TOOLING',
      included: true,
      exclusionReason: null,
    };
  }

  if (isConfigFile(baseLower)) {
    return {
      ...entry,
      language,
      category: 'CONFIG',
      included: true,
      exclusionReason: null,
    };
  }

  if (isDocumentationFile(baseLower)) {
    return {
      ...entry,
      language,
      category: 'DOCUMENTATION',
      included: true,
      exclusionReason: null,
    };
  }

  if (SOURCE_EXTENSIONS.has(ext)) {
    return {
      ...entry,
      language,
      category: 'SOURCE',
      included: true,
      exclusionReason: null,
    };
  }

  return {
    ...entry,
    language,
    category: 'UNKNOWN',
    included: true,
    exclusionReason: null,
  };
}
