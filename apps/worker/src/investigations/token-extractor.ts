import { normalizeRepoRelativePath } from '../semantic/path-utils.js';

export interface ExtractedFileLineHint {
  rawToken: string;
  normalizedPath: string;
  line: number;
  column: number | null;
}

export interface ExtractedPathToken {
  rawToken: string;
  normalizedPath: string;
}

export interface ExtractedQualifiedName {
  rawToken: string;
  canonicalQualifiedName: string;
  segments: string[];
  terminalName: string;
}

export interface ExtractedSymbolName {
  rawToken: string;
  name: string;
}

export interface ExtractedSymptomTokens {
  fileLineHints: ExtractedFileLineHint[];
  pathTokens: ExtractedPathToken[];
  qualifiedNames: ExtractedQualifiedName[];
  symbolNames: ExtractedSymbolName[];
}

export interface TokenExtractionLimits {
  maxFileLineHints: number;
  maxPathTokens: number;
  maxQualifiedNames: number;
  maxSymbolNames: number;
}

export const DEFAULT_TOKEN_EXTRACTION_LIMITS: TokenExtractionLimits = {
  maxFileLineHints: 32,
  maxPathTokens: 32,
  maxQualifiedNames: 32,
  maxSymbolNames: 64,
};

const KNOWN_FILE_EXTENSIONS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'go',
  'rs',
  'java',
  'json',
  'yaml',
  'yml',
  'toml',
  'md',
  'mdx',
  'css',
  'scss',
  'html',
  'sql',
  'prisma',
  'sh',
  'ps1',
]);

const SYMBOL_STOPWORDS = new Set([
  'error',
  'typeerror',
  'referenceerror',
  'syntaxerror',
  'rangeerror',
  'exception',
  'null',
  'undefined',
  'true',
  'false',
  'return',
  'const',
  'let',
  'var',
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'import',
  'export',
  'from',
  'with',
  'that',
  'this',
  'line',
  'file',
  'failed',
  'expected',
  'received',
  'throws',
  'threw',
  'cannot',
  'read',
  'property',
  'properties',
  'reading',
  'object',
  'string',
  'number',
  'boolean',
  'async',
  'await',
  'promise',
  'rejected',
  'at',
]);

const DELIMITERS_REGEX = /^[\s'"`()[\]{}<>,;!?]+|[\s'"`()[\]{}<>,;!?]+$/g;

function stripDiffAndRelativePrefixes(rawPath: string): string {
  let cleaned = rawPath.replaceAll('\\', '/');
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
    cleaned = cleaned.slice(2);
  }
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

function tryNormalizePathToken(rawPath: string): string | null {
  const cleaned = stripDiffAndRelativePrefixes(rawPath.replace(DELIMITERS_REGEX, ''));
  if (cleaned.length === 0) {
    return null;
  }
  try {
    const normalized = normalizeRepoRelativePath(cleaned);
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

function hasKnownFileExtension(token: string): boolean {
  const lastDot = token.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === token.length - 1) {
    return false;
  }
  const ext = token.slice(lastDot + 1).toLowerCase();
  return KNOWN_FILE_EXTENSIONS.has(ext);
}

function isInterestingSymbolIdentifier(token: string): boolean {
  if (SYMBOL_STOPWORDS.has(token.toLowerCase())) {
    return false;
  }
  if (token.length >= 3) {
    return true;
  }
  if (token.length === 2) {
    return /[a-z][A-Z]|[A-Z][a-z]|_/.test(token);
  }
  return false;
}

/**
 * Deterministically extracts bounded, deduplicated file-line hints, path tokens,
 * qualified names, and symbol names from a symptom description.
 */
export function extractSymptomTokens(
  description: string,
  limits: TokenExtractionLimits = DEFAULT_TOKEN_EXTRACTION_LIMITS,
): ExtractedSymptomTokens {
  const normalizedText = description.replace(/\r\n/g, '\n');

  const fileLineHints: ExtractedFileLineHint[] = [];
  const seenHints = new Set<string>();

  const pathTokens: ExtractedPathToken[] = [];
  const seenPaths = new Set<string>();

  const qualifiedNames: ExtractedQualifiedName[] = [];
  const seenQualified = new Set<string>();

  const symbolNames: ExtractedSymbolName[] = [];
  const seenSymbols = new Set<string>();

  const addPathToken = (rawToken: string, normalizedPath: string) => {
    if (seenPaths.has(normalizedPath) || pathTokens.length >= limits.maxPathTokens) {
      return;
    }
    seenPaths.add(normalizedPath);
    pathTokens.push({ rawToken, normalizedPath });
  };

  const addFileLineHint = (
    rawToken: string,
    rawPath: string,
    lineNum: number,
    colNum: number | null,
  ) => {
    if (!Number.isInteger(lineNum) || lineNum < 1) {
      return;
    }
    const normalizedPath = tryNormalizePathToken(rawPath);
    if (!normalizedPath) {
      return;
    }
    const validCol = colNum !== null && Number.isInteger(colNum) && colNum >= 1 ? colNum : null;
    const key = `${normalizedPath}:${lineNum}:${validCol ?? ''}`;
    if (!seenHints.has(key) && fileLineHints.length < limits.maxFileLineHints) {
      seenHints.add(key);
      fileLineHints.push({
        rawToken,
        normalizedPath,
        line: lineNum,
        column: validCol,
      });
    }
    addPathToken(rawPath, normalizedPath);
  };

  const addSymbolName = (rawToken: string, name: string) => {
    if (!isInterestingSymbolIdentifier(name)) {
      return;
    }
    if (seenSymbols.has(name) || symbolNames.length >= limits.maxSymbolNames) {
      return;
    }
    seenSymbols.add(name);
    symbolNames.push({ rawToken, name });
  };

  // 1. File + line (+ column) patterns:
  //    a) path:line(:col)? or path#L<line>(C<col>)?
  const pathLineRegex =
    /([^\s'"`()[\]{}<>,;!?]+?)(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?)(?=[\s'"`()[\]{}<>,;!?]|$)/g;
  for (const match of normalizedText.matchAll(pathLineRegex)) {
    const rawToken = match[0];
    const rawPath = match[1] ?? '';
    if (!rawPath.includes('/') && !rawPath.includes('\\') && !hasKnownFileExtension(rawPath)) {
      continue;
    }
    const lineStr = match[2] ?? match[4];
    const colStr = match[3] ?? match[5];
    const lineNum = lineStr ? Number.parseInt(lineStr, 10) : 0;
    const colNum = colStr ? Number.parseInt(colStr, 10) : null;
    addFileLineHint(rawToken, rawPath, lineNum, colNum);
  }

  //    b) `file "path", line 42` (Python-style tracebacks)
  const pyFileLineRegex = /file\s+["']([^"'\n]+)["'],\s*line\s+(\d+)/gi;
  for (const match of normalizedText.matchAll(pyFileLineRegex)) {
    const rawToken = match[0];
    const rawPath = match[1] ?? '';
    const lineNum = match[2] ? Number.parseInt(match[2], 10) : 0;
    addFileLineHint(rawToken, rawPath, lineNum, null);
  }

  // 2. Standalone path tokens
  const whitespaceTokens = normalizedText.split(/\s+/);
  for (const chunk of whitespaceTokens) {
    const trimmed = chunk.replace(DELIMITERS_REGEX, '');
    if (trimmed.length === 0) {
      continue;
    }
    const candidatePath = trimmed.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/, '');
    if (
      candidatePath.includes('/') ||
      candidatePath.includes('\\') ||
      hasKnownFileExtension(candidatePath)
    ) {
      const normalizedPath = tryNormalizePathToken(candidatePath);
      if (normalizedPath) {
        addPathToken(trimmed, normalizedPath);
      }
    }
  }

  // 3. Qualified names (A.B, A::B::C) excluding known file-extension pairs
  const qualifiedRegex = /\b([A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)+)\b/g;
  for (const match of normalizedText.matchAll(qualifiedRegex)) {
    const rawToken = match[1];
    if (!rawToken) {
      continue;
    }
    if (!rawToken.includes('::') && hasKnownFileExtension(rawToken)) {
      continue;
    }
    const canonical = rawToken.replaceAll('::', '.');
    const segments = canonical.split('.');
    if (segments.length < 2) {
      continue;
    }
    const terminalName = segments[segments.length - 1]!;
    if (!seenQualified.has(canonical) && qualifiedNames.length < limits.maxQualifiedNames) {
      seenQualified.add(canonical);
      qualifiedNames.push({
        rawToken,
        canonicalQualifiedName: canonical,
        segments,
        terminalName,
      });
    }
    addSymbolName(rawToken, terminalName);
  }

  // 4. Standalone symbol identifiers
  const identRegex = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
  for (const match of normalizedText.matchAll(identRegex)) {
    const ident = match[1];
    if (!ident) {
      continue;
    }
    addSymbolName(ident, ident);
  }

  return {
    fileLineHints,
    pathTokens,
    qualifiedNames,
    symbolNames,
  };
}
