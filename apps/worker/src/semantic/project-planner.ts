import path from 'node:path';
import type { SupportedSourceLanguage } from '@forgelens/contracts';
import ts from 'typescript';
import {
  assertSafePathSyntax,
  classifyVirtualPath,
  normalizeRepoRelativePath,
  resolveRepoRelativeReference,
  VIRTUAL_REPO_ROOT,
} from './path-utils.js';
import { createVirtualFileSystem, createVirtualParseConfigHost } from './virtual-host.js';

export const MAX_TSCONFIG_EXTENDS_DEPTH = 8;
export const FALLBACK_PROJECT_KEY = '__fallback__';

export interface SemanticInventoryFileInput {
  path: string;
  objectSha: string;
  language: string | null;
  category: string;
  included: boolean;
  sizeBytes: number | null;
}

export interface SemanticConfigFileInput {
  path: string;
  objectSha: string;
  content: string;
}

export interface SemanticSourceFileRef {
  path: string;
  objectSha: string;
  language: SupportedSourceLanguage;
  sizeBytes: number | null;
}

export interface SemanticConfigDiagnostic {
  filePath: string;
  severity: 'ERROR' | 'WARNING' | 'INFO';
  code: string;
  message: string;
}

export interface WorkspacePackageInfo {
  name: string;
  directory: string;
  packageJsonPath: string;
  moduleType: 'module' | 'commonjs' | null;
  dependencies: ReadonlySet<string>;
  devDependencies: ReadonlySet<string>;
  peerDependencies: ReadonlySet<string>;
  optionalDependencies: ReadonlySet<string>;
}

export interface PlannedSemanticProject {
  projectKey: string;
  configPath: string | null;
  projectDir: string;
  isFallback: boolean;
  status: 'READY' | 'DEGRADED';
  failureReason: string | null;
  sourceFiles: SemanticSourceFileRef[];
  configFiles: SemanticConfigFileInput[];
  extendsChain: string[];
  projectReferences: string[];
  moduleType: 'module' | 'commonjs' | null;
  compilerOptions: ts.CompilerOptions;
  diagnostics: SemanticConfigDiagnostic[];
}

export interface SemanticProjectPlan {
  projects: PlannedSemanticProject[];
  workspaces: WorkspacePackageInfo[];
  diagnostics: SemanticConfigDiagnostic[];
}

function isJsTsLanguage(lang: string | null): lang is SupportedSourceLanguage {
  return lang === 'typescript' || lang === 'tsx' || lang === 'javascript' || lang === 'jsx';
}

export function isSemanticConfigFilePath(repoRelPath: string): boolean {
  const base = path.posix.basename(repoRelPath).toLowerCase();
  return (
    base === 'package.json' ||
    base === 'pnpm-workspace.yaml' ||
    /^tsconfig(\..+)?\.json$/i.test(base) ||
    /^jsconfig(\..+)?\.json$/i.test(base)
  );
}

function isTsOrJsConfigPath(repoRelPath: string): boolean {
  const base = path.posix.basename(repoRelPath).toLowerCase();
  return /^tsconfig(\..+)?\.json$/i.test(base) || /^jsconfig(\..+)?\.json$/i.test(base);
}

/**
 * Lightweight deterministic parser for `pnpm-workspace.yaml` `packages:` entries.
 */
function parsePnpmWorkspaceGlobs(yamlContent: string): string[] {
  const globs: string[] = [];
  const lines = yamlContent.split(/\r?\n/);
  let inPackages = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.replace(/#.*$/, '').trim();
    if (!trimmed) continue;
    if (/^packages\s*:/i.test(trimmed)) {
      inPackages = true;
      continue;
    }
    if (inPackages) {
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t') && !trimmed.startsWith('-')) {
        break;
      }
      const match = /^-\s*['"]?([^'"]+)['"]?$/.exec(trimmed);
      if (match?.[1]) {
        globs.push(match[1].trim().replace(/\/+$/, ''));
      }
    }
  }
  return globs.sort();
}

function matchesSimpleWorkspaceGlob(dir: string, globPattern: string): boolean {
  const clean = globPattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (clean.endsWith('/*')) {
    const prefix = clean.slice(0, -1);
    return dir.startsWith(prefix) && !dir.slice(prefix.length).includes('/');
  }
  if (clean.endsWith('/**')) {
    const prefix = clean.slice(0, -2);
    return dir.startsWith(prefix);
  }
  return dir === clean;
}

function parsePackageJson(
  repoPath: string,
  content: string,
): {
  info: WorkspacePackageInfo | null;
  workspaces: string[];
  diagnostic?: SemanticConfigDiagnostic;
} {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const name = typeof parsed['name'] === 'string' ? parsed['name'] : path.posix.dirname(repoPath);
    const moduleType =
      parsed['type'] === 'module'
        ? ('module' as const)
        : parsed['type'] === 'commonjs'
          ? ('commonjs' as const)
          : null;

    const extractDepSet = (key: string): Set<string> => {
      const val = parsed[key];
      if (!val || typeof val !== 'object' || Array.isArray(val)) return new Set();
      return new Set(Object.keys(val as Record<string, unknown>));
    };

    const workspaces: string[] = [];
    const rawWorkspaces = parsed['workspaces'];
    if (Array.isArray(rawWorkspaces)) {
      for (const w of rawWorkspaces) {
        if (typeof w === 'string') workspaces.push(w.trim());
      }
    } else if (
      rawWorkspaces &&
      typeof rawWorkspaces === 'object' &&
      Array.isArray((rawWorkspaces as Record<string, unknown>)['packages'])
    ) {
      for (const w of (rawWorkspaces as Record<string, unknown>)['packages'] as unknown[]) {
        if (typeof w === 'string') workspaces.push(w.trim());
      }
    }

    const dir = path.posix.dirname(repoPath);
    return {
      info: {
        name,
        directory: dir === '.' ? '' : dir,
        packageJsonPath: repoPath,
        moduleType,
        dependencies: extractDepSet('dependencies'),
        devDependencies: extractDepSet('devDependencies'),
        peerDependencies: extractDepSet('peerDependencies'),
        optionalDependencies: extractDepSet('optionalDependencies'),
      },
      workspaces,
    };
  } catch (err) {
    return {
      info: null,
      workspaces: [],
      diagnostic: {
        filePath: repoPath,
        severity: 'WARNING',
        code: 'INVALID_PACKAGE_JSON',
        message: `Failed to parse ${repoPath}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
}

interface ExtendsCheckResult {
  ok: boolean;
  failureCode?: string;
  failureMessage?: string;
  chain: string[];
}

function validateConfigExtendsAndSecurity(
  configPath: string,
  configByPath: ReadonlyMap<string, SemanticConfigFileInput>,
): ExtendsCheckResult {
  const visited = new Set<string>();
  const chain: string[] = [];

  const visit = (currentPath: string, depth: number): ExtendsCheckResult => {
    if (visited.has(currentPath)) {
      return {
        ok: false,
        failureCode: 'CONFIG_EXTENDS_CYCLE',
        failureMessage: `Cyclic tsconfig extends detected at ${currentPath}`,
        chain,
      };
    }
    if (depth > MAX_TSCONFIG_EXTENDS_DEPTH) {
      return {
        ok: false,
        failureCode: 'CONFIG_EXTENDS_DEPTH_EXCEEDED',
        failureMessage: `tsconfig extends depth exceeded maximum of ${MAX_TSCONFIG_EXTENDS_DEPTH} at ${currentPath}`,
        chain,
      };
    }

    visited.add(currentPath);
    chain.push(currentPath);

    const cfg = configByPath.get(currentPath);
    if (!cfg) {
      return {
        ok: false,
        failureCode: 'MISSING_EXTENDS_TARGET',
        failureMessage: `Referenced extends target '${currentPath}' does not exist in snapshot`,
        chain,
      };
    }

    const parsed = ts.parseConfigFileTextToJson(currentPath, cfg.content);
    if (parsed.error || !parsed.config || typeof parsed.config !== 'object') {
      return {
        ok: false,
        failureCode: 'INVALID_TSCONFIG_JSON',
        failureMessage: `Invalid JSON in ${currentPath}`,
        chain,
      };
    }

    const rawConfig = parsed.config as Record<string, unknown>;

    // Validate unsafe `files` entries (absolute paths or traversal)
    if (Array.isArray(rawConfig['files'])) {
      for (const f of rawConfig['files']) {
        if (typeof f !== 'string') continue;
        try {
          assertSafePathSyntax(f);
          if (f.startsWith('/')) {
            return {
              ok: false,
              failureCode: 'UNSAFE_CONFIG_PATH',
              failureMessage: `Absolute path rejected in tsconfig 'files': ${f}`,
              chain,
            };
          }
          resolveRepoRelativeReference(currentPath, f);
        } catch (err) {
          return {
            ok: false,
            failureCode: 'UNSAFE_CONFIG_PATH',
            failureMessage: err instanceof Error ? err.message : `Unsafe path in ${currentPath}`,
            chain,
          };
        }
      }
    }

    // Validate compilerOptions.paths & plugins
    const compilerOpts = rawConfig['compilerOptions'];
    if (compilerOpts && typeof compilerOpts === 'object' && !Array.isArray(compilerOpts)) {
      const co = compilerOpts as Record<string, unknown>;
      if (Array.isArray(co['plugins']) && co['plugins'].length > 0) {
        return {
          ok: false,
          failureCode: 'UNSUPPORTED_COMPILER_PLUGINS',
          failureMessage: `compilerOptions.plugins is unsupported for untrusted repositories in ${currentPath}`,
          chain,
        };
      }
      if (co['paths'] && typeof co['paths'] === 'object' && !Array.isArray(co['paths'])) {
        const baseDir =
          typeof co['baseUrl'] === 'string'
            ? resolveRepoRelativeReference(currentPath, co['baseUrl'])
            : path.posix.dirname(currentPath) === '.'
              ? ''
              : path.posix.dirname(currentPath);

        for (const targets of Object.values(co['paths'] as Record<string, unknown>)) {
          if (!Array.isArray(targets)) continue;
          for (const target of targets) {
            if (typeof target !== 'string') continue;
            try {
              assertSafePathSyntax(target);
              if (target.startsWith('/')) {
                return {
                  ok: false,
                  failureCode: 'UNSAFE_CONFIG_PATH',
                  failureMessage: `Absolute path rejected in compilerOptions.paths: ${target}`,
                  chain,
                };
              }
              const baseFile = baseDir.length === 0 ? 'dummy.ts' : `${baseDir}/dummy.ts`;
              resolveRepoRelativeReference(baseFile, target);
            } catch (err) {
              return {
                ok: false,
                failureCode: 'UNSAFE_CONFIG_PATH',
                failureMessage:
                  err instanceof Error ? err.message : `Unsafe paths mapping in ${currentPath}`,
                chain,
              };
            }
          }
        }
      }
    }

    const rawExtends = rawConfig['extends'];
    const extendsList =
      typeof rawExtends === 'string'
        ? [rawExtends]
        : Array.isArray(rawExtends)
          ? rawExtends.filter((x): x is string => typeof x === 'string')
          : [];

    for (const ext of extendsList) {
      let safeExt: string;
      try {
        safeExt = assertSafePathSyntax(ext);
      } catch (err) {
        return {
          ok: false,
          failureCode: 'UNSAFE_CONFIG_PATH',
          failureMessage: err instanceof Error ? err.message : `Unsafe extends path: ${ext}`,
          chain,
        };
      }

      if (!safeExt.startsWith('./') && !safeExt.startsWith('../')) {
        return {
          ok: false,
          failureCode: 'UNSUPPORTED_EXTERNAL_EXTENDS',
          failureMessage: `External extends specifier '${ext}' is not available in virtual snapshot`,
          chain,
        };
      }

      let resolvedExt: string;
      try {
        resolvedExt = resolveRepoRelativeReference(currentPath, safeExt);
      } catch (err) {
        return {
          ok: false,
          failureCode: 'UNSAFE_CONFIG_PATH',
          failureMessage: err instanceof Error ? err.message : `Unsafe extends target: ${ext}`,
          chain,
        };
      }

      const candidate = configByPath.has(resolvedExt)
        ? resolvedExt
        : configByPath.has(`${resolvedExt}.json`)
          ? `${resolvedExt}.json`
          : resolvedExt;

      const sub = visit(candidate, depth + 1);
      if (!sub.ok) return sub;
    }

    return { ok: true, chain };
  };

  return visit(configPath, 0);
}

/**
 * Discovers semantic TypeScript/JavaScript projects deterministically from verified
 * inventory entries and loaded configuration blobs.
 */
export function discoverSemanticProjects(options: {
  inventoryFiles: readonly SemanticInventoryFileInput[];
  configFiles: readonly SemanticConfigFileInput[];
}): SemanticProjectPlan {
  const seenSourcePaths = new Set<string>();
  const sourceFiles: SemanticSourceFileRef[] = [];
  const diagnostics: SemanticConfigDiagnostic[] = [];

  for (const entry of options.inventoryFiles) {
    if (!entry.included) continue;
    const norm = normalizeRepoRelativePath(entry.path);
    if (entry.category !== 'SOURCE' && entry.category !== 'TEST') continue;
    if (!isJsTsLanguage(entry.language)) continue;
    if (seenSourcePaths.has(norm)) {
      throw new Error(`Duplicate source path in semantic project planner: ${norm}`);
    }
    seenSourcePaths.add(norm);
    sourceFiles.push({
      path: norm,
      objectSha: entry.objectSha,
      language: entry.language,
      sizeBytes: entry.sizeBytes,
    });
  }
  sourceFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const configByPath = new Map<string, SemanticConfigFileInput>();
  for (const cfg of options.configFiles) {
    const norm = normalizeRepoRelativePath(cfg.path);
    if (configByPath.has(norm)) {
      throw new Error(`Duplicate config path in semantic project planner: ${norm}`);
    }
    configByPath.set(norm, { ...cfg, path: norm });
  }

  // Parse package.json & pnpm-workspace.yaml
  const packageInfos = new Map<string, WorkspacePackageInfo>();
  let workspaceGlobs: string[] = [];
  const pnpmWorkspace = configByPath.get('pnpm-workspace.yaml');
  if (pnpmWorkspace) {
    workspaceGlobs.push(...parsePnpmWorkspaceGlobs(pnpmWorkspace.content));
  }

  for (const [cfgPath, cfg] of [...configByPath.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )) {
    if (path.posix.basename(cfgPath).toLowerCase() === 'package.json') {
      const parsed = parsePackageJson(cfgPath, cfg.content);
      if (parsed.diagnostic) diagnostics.push(parsed.diagnostic);
      if (parsed.info) {
        packageInfos.set(parsed.info.directory, parsed.info);
      }
      if (cfgPath === 'package.json') {
        workspaceGlobs.push(...parsed.workspaces);
      }
    }
  }
  workspaceGlobs = [...new Set(workspaceGlobs)].sort();

  const workspaces: WorkspacePackageInfo[] = [];
  for (const pkg of packageInfos.values()) {
    if (
      pkg.directory === '' ||
      workspaceGlobs.some((g) => matchesSimpleWorkspaceGlob(pkg.directory, g))
    ) {
      workspaces.push(pkg);
    }
  }
  workspaces.sort((a, b) => (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0));

  const resolveModuleTypeForDir = (dir: string): 'module' | 'commonjs' | null => {
    let cur = dir;
    while (true) {
      const pkg = packageInfos.get(cur);
      if (pkg?.moduleType) return pkg.moduleType;
      if (cur === '') break;
      const parent = path.posix.dirname(cur);
      cur = parent === '.' ? '' : parent;
    }
    return null;
  };

  // Build virtual FS containing source path stubs (empty content) + full config files for TS config matching
  const vfsEntries = new Map<string, string>();
  for (const sf of sourceFiles) {
    vfsEntries.set(sf.path, '');
  }
  for (const [cfgPath, cfg] of configByPath) {
    vfsEntries.set(cfgPath, cfg.content);
  }
  const vfs = createVirtualFileSystem(vfsEntries);
  const parseHost = createVirtualParseConfigHost(vfs);

  const tsConfigPaths = [...configByPath.keys()].filter(isTsOrJsConfigPath).sort();
  interface ParsedConfigCandidate {
    configPath: string;
    projectDir: string;
    depth: number;
    status: 'READY' | 'DEGRADED';
    failureReason: string | null;
    matchedFiles: Set<string>;
    extendsChain: string[];
    projectReferences: string[];
    compilerOptions: ts.CompilerOptions;
    diagnostics: SemanticConfigDiagnostic[];
  }

  const candidates: ParsedConfigCandidate[] = [];

  for (const cfgPath of tsConfigPaths) {
    const cfgDirRaw = path.posix.dirname(cfgPath);
    const projectDir = cfgDirRaw === '.' ? '' : cfgDirRaw;
    const depth = projectDir === '' ? 0 : projectDir.split('/').length;
    const projDiags: SemanticConfigDiagnostic[] = [];

    const extCheck = validateConfigExtendsAndSecurity(cfgPath, configByPath);
    if (!extCheck.ok) {
      projDiags.push({
        filePath: cfgPath,
        severity: 'ERROR',
        code: extCheck.failureCode ?? 'INVALID_TSCONFIG',
        message: extCheck.failureMessage ?? `Invalid tsconfig ${cfgPath}`,
      });
      candidates.push({
        configPath: cfgPath,
        projectDir,
        depth,
        status: 'DEGRADED',
        failureReason: extCheck.failureCode ?? 'INVALID_TSCONFIG',
        matchedFiles: new Set(),
        extendsChain: extCheck.chain,
        projectReferences: [],
        compilerOptions: { noEmit: true, allowJs: true, typeRoots: [] },
        diagnostics: projDiags,
      });
      continue;
    }

    const virtualCfgPath = `${VIRTUAL_REPO_ROOT}/${cfgPath}`;
    const virtualBaseDir =
      projectDir === '' ? VIRTUAL_REPO_ROOT : `${VIRTUAL_REPO_ROOT}/${projectDir}`;
    const readResult = ts.readConfigFile(virtualCfgPath, (p) => vfs.readFile(p));
    if (readResult.error) {
      const msg = ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n');
      projDiags.push({
        filePath: cfgPath,
        severity: 'ERROR',
        code: 'INVALID_TSCONFIG_JSON',
        message: msg,
      });
      candidates.push({
        configPath: cfgPath,
        projectDir,
        depth,
        status: 'DEGRADED',
        failureReason: 'INVALID_TSCONFIG_JSON',
        matchedFiles: new Set(),
        extendsChain: extCheck.chain,
        projectReferences: [],
        compilerOptions: { noEmit: true, allowJs: true, typeRoots: [] },
        diagnostics: projDiags,
      });
      continue;
    }

    const parsed = ts.parseJsonConfigFileContent(
      readResult.config,
      parseHost,
      virtualBaseDir,
      { noEmit: true, typeRoots: [] },
      virtualCfgPath,
    );

    // Collect project references without building
    const refs: string[] = [];
    if (parsed.projectReferences) {
      for (const r of parsed.projectReferences) {
        const classified = classifyVirtualPath(r.path);
        if (classified.root === 'REPO') {
          refs.push(classified.repoPath);
        }
      }
    }

    // Solution-style configs (`files: []` + `references`) do not own files directly
    const rawFilesArr = (readResult.config as Record<string, unknown>)?.['files'];
    const isSolutionConfig =
      Array.isArray(rawFilesArr) && rawFilesArr.length === 0 && refs.length > 0;
    if (isSolutionConfig) {
      continue;
    }

    const matchedFiles = new Set<string>();
    for (const fileName of parsed.fileNames) {
      const classified = classifyVirtualPath(fileName);
      if (classified.root === 'REPO' && seenSourcePaths.has(classified.repoPath)) {
        matchedFiles.add(classified.repoPath);
      }
    }

    // Sanitize compiler options: always force noEmit and virtual-only typeRoots
    const normalizedOptions: ts.CompilerOptions = {
      ...parsed.options,
      noEmit: true,
      typeRoots: [],
    };
    delete (normalizedOptions as Record<string, unknown>)['plugins'];

    candidates.push({
      configPath: cfgPath,
      projectDir,
      depth,
      status: 'READY',
      failureReason: null,
      matchedFiles,
      extendsChain: extCheck.chain,
      projectReferences: refs.sort(),
      compilerOptions: normalizedOptions,
      diagnostics: projDiags,
    });
  }

  // Assign each source file deterministically to its nearest matching project config
  const assignedByProject = new Map<string, SemanticSourceFileRef[]>();
  for (const c of candidates) {
    assignedByProject.set(c.configPath, []);
  }
  const fallbackFiles: SemanticSourceFileRef[] = [];

  for (const sf of sourceFiles) {
    const matching = candidates.filter((c) => c.matchedFiles.has(sf.path));
    if (matching.length === 0) {
      fallbackFiles.push(sf);
      continue;
    }
    // Nearest enclosing config = highest depth, tie-break preferring `tsconfig.json`/`jsconfig.json` then lexicographical
    matching.sort((a, b) => {
      if (b.depth !== a.depth) return b.depth - a.depth;
      const aPrimary = path.posix.basename(a.configPath).toLowerCase() === 'tsconfig.json' ? 0 : 1;
      const bPrimary = path.posix.basename(b.configPath).toLowerCase() === 'tsconfig.json' ? 0 : 1;
      if (aPrimary !== bPrimary) return aPrimary - bPrimary;
      return a.configPath < b.configPath ? -1 : a.configPath > b.configPath ? 1 : 0;
    });

    const winner = matching[0]!;
    if (matching.length > 1 && matching[1]!.depth === winner.depth) {
      winner.diagnostics.push({
        filePath: sf.path,
        severity: 'WARNING',
        code: 'OVERLAPPING_PROJECT_ASSIGNMENT',
        message: `File '${sf.path}' matched multiple configs at depth ${winner.depth}; assigned deterministically to '${winner.configPath}'`,
      });
    }
    assignedByProject.get(winner.configPath)!.push(sf);
  }

  const allConfigList = [...configByPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const extendedBaseConfigs = new Set<string>();
  for (const c of candidates) {
    for (let i = 1; i < c.extendsChain.length; i += 1) {
      extendedBaseConfigs.add(c.extendsChain[i]!);
    }
  }

  const projects: PlannedSemanticProject[] = candidates
    .filter((c) => {
      const assigned = assignedByProject.get(c.configPath) ?? [];
      if (c.status === 'READY' && assigned.length === 0 && extendedBaseConfigs.has(c.configPath)) {
        return false;
      }
      return true;
    })
    .map((c) => ({
      projectKey: c.configPath,
      configPath: c.configPath,
      projectDir: c.projectDir,
      isFallback: false,
      status: c.status,
      failureReason: c.failureReason,
      sourceFiles: assignedByProject.get(c.configPath) ?? [],
      configFiles: allConfigList,
      extendsChain: c.extendsChain,
      projectReferences: c.projectReferences,
      moduleType: resolveModuleTypeForDir(c.projectDir),
      compilerOptions: c.compilerOptions,
      diagnostics: c.diagnostics,
    }));

  if (fallbackFiles.length > 0) {
    projects.push({
      projectKey: FALLBACK_PROJECT_KEY,
      configPath: null,
      projectDir: '',
      isFallback: true,
      status: 'READY',
      failureReason: null,
      sourceFiles: fallbackFiles,
      configFiles: allConfigList,
      extendsChain: [],
      projectReferences: [],
      moduleType: resolveModuleTypeForDir(''),
      compilerOptions: {
        noEmit: true,
        allowJs: true,
        checkJs: false,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        jsx: ts.JsxEmit.ReactJSX,
        typeRoots: [],
      },
      diagnostics: [
        {
          filePath: FALLBACK_PROJECT_KEY,
          severity: 'INFO',
          code: 'SYNTHETIC_FALLBACK_PROJECT',
          message: `Assigned ${fallbackFiles.length} unconfigured JS/TS file(s) to synthetic fallback project`,
        },
      ],
    });
  }

  projects.sort((a, b) => (a.projectKey < b.projectKey ? -1 : a.projectKey > b.projectKey ? 1 : 0));

  return { projects, workspaces, diagnostics };
}
