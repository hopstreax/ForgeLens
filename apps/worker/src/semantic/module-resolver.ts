import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  computeCanonicalSymbolEdgeId,
  type ExtractedSemanticEdge,
  type ResolvedModuleBinding,
  type SemanticResolutionReason,
  type SemanticResolutionStatus,
  type SemanticStructuralSymbolRef,
} from '@forgelens/contracts';
import ts from 'typescript';
import { classifyVirtualPath } from './path-utils.js';
import type { SemanticConfigFileInput } from './project-planner.js';
import type { SemanticSubprocessDiagnostic } from './subprocess-contracts.js';
import { getNodeSpan1Based, StructuralSymbolIndex } from './symbol-aligner.js';
import type { VirtualFileSystem } from './virtual-host.js';

const MAX_ALIAS_HOPS = 16;
const BUILTIN_SET = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
]);

interface PackageDepIndex {
  name: string | null;
  directory: string;
  declaredDeps: ReadonlySet<string>;
  exportsField: unknown;
  mainField: string | null;
  moduleField: string | null;
  typesField: string | null;
}

function extractPackageNameFromSpecifier(specifier: string): string {
  if (specifier.startsWith('node:')) {
    return specifier;
  }
  const parts = specifier.split('/');
  if (specifier.startsWith('@') && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

export function buildPackageIndex(configFiles: readonly SemanticConfigFileInput[]): {
  byDir: Map<string, PackageDepIndex>;
  workspaceByName: Map<string, PackageDepIndex>;
  workspaceNames: Set<string>;
} {
  const byDir = new Map<string, PackageDepIndex>();
  const workspaceByName = new Map<string, PackageDepIndex>();
  const workspaceNames = new Set<string>();

  for (const cfg of configFiles) {
    if (path.posix.basename(cfg.path).toLowerCase() !== 'package.json') continue;
    try {
      const parsed = JSON.parse(cfg.content) as Record<string, unknown>;
      const dirRaw = path.posix.dirname(cfg.path);
      const directory = dirRaw === '.' ? '' : dirRaw;
      const name = typeof parsed['name'] === 'string' ? parsed['name'] : null;

      const declared = new Set<string>();
      for (const field of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]) {
        const obj = parsed[field];
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          for (const dep of Object.keys(obj as Record<string, unknown>)) {
            declared.add(dep);
          }
        }
      }
      const info: PackageDepIndex = {
        name,
        directory,
        declaredDeps: declared,
        exportsField: parsed['exports'],
        mainField: typeof parsed['main'] === 'string' ? parsed['main'] : null,
        moduleField: typeof parsed['module'] === 'string' ? parsed['module'] : null,
        typesField: typeof parsed['types'] === 'string' ? parsed['types'] : null,
      };
      byDir.set(directory, info);
      if (name && directory !== '') {
        workspaceNames.add(name);
        workspaceByName.set(name, info);
      }
    } catch {
      // Malformed package.json already diagnosed in planner
    }
  }

  return { byDir, workspaceByName, workspaceNames };
}

function resolveExportConditionTarget(target: unknown): string | null {
  if (typeof target === 'string') {
    return target;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveExportConditionTarget(item);
      if (resolved) return resolved;
    }
    return null;
  }
  if (target && typeof target === 'object') {
    const rec = target as Record<string, unknown>;
    for (const cond of ['types', 'import', 'node', 'default', 'require']) {
      if (cond in rec) {
        const resolved = resolveExportConditionTarget(rec[cond]);
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

export function resolveWorkspaceExportVirtualFile(
  specifier: string,
  workspaceByName: ReadonlyMap<string, PackageDepIndex>,
  compilerOptions: ts.CompilerOptions,
  compilerHost: ts.CompilerHost,
): string | null {
  const pkgName = extractPackageNameFromSpecifier(specifier);
  const ws = workspaceByName.get(pkgName);
  if (!ws) return null;

  const subpath = specifier === pkgName ? '.' : `.${specifier.slice(pkgName.length)}`;
  let relTarget: string | null = null;

  if (ws.exportsField !== undefined) {
    if (typeof ws.exportsField === 'string' && subpath === '.') {
      relTarget = ws.exportsField;
    } else if (
      ws.exportsField &&
      typeof ws.exportsField === 'object' &&
      !Array.isArray(ws.exportsField)
    ) {
      const expMap = ws.exportsField as Record<string, unknown>;
      if (subpath in expMap) {
        relTarget = resolveExportConditionTarget(expMap[subpath]);
      } else {
        // Wildcard pattern match (e.g. "./*": "./src/*.ts")
        for (const [pattern, val] of Object.entries(expMap)) {
          const starIdx = pattern.indexOf('*');
          if (starIdx === -1) continue;
          const prefix = pattern.slice(0, starIdx);
          const suffix = pattern.slice(starIdx + 1);
          if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
            const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
            const rawVal = resolveExportConditionTarget(val);
            if (rawVal) {
              relTarget = rawVal.replace('*', matched);
              break;
            }
          }
        }
      }
    }
  } else if (subpath === '.') {
    relTarget = ws.typesField ?? ws.moduleField ?? ws.mainField ?? './src/index.ts';
  }

  if (!relTarget || (!relTarget.startsWith('./') && !relTarget.startsWith('../'))) {
    return null;
  }

  const fakePkgFile = `/__forgelens_repo__/${ws.directory}/package.json`;
  const tsResolved = ts.resolveModuleName(relTarget, fakePkgFile, compilerOptions, compilerHost);
  if (tsResolved.resolvedModule) {
    return tsResolved.resolvedModule.resolvedFileName;
  }
  return null;
}

function isDeclaredExternalPackage(
  pkgName: string,
  containingRepoPath: string,
  packageByDir: ReadonlyMap<string, PackageDepIndex>,
): boolean {
  let cur = path.posix.dirname(containingRepoPath);
  if (cur === '.') cur = '';

  while (true) {
    const pkg = packageByDir.get(cur);
    if (pkg?.declaredDeps.has(pkgName)) {
      return true;
    }
    if (cur === '') break;
    const parent = path.posix.dirname(cur);
    cur = parent === '.' ? '' : parent;
  }
  return false;
}

export interface ModuleResolutionResult {
  status: SemanticResolutionStatus;
  reason: SemanticResolutionReason;
  resolvedTargetPath: string | null;
  externalPackage: string | null;
  declaredPackage: string | null;
}

export function resolveModuleSpecifierWithEvidence(options: {
  specifier: string;
  containingVirtualFile: string;
  containingRepoPath: string;
  compilerOptions: ts.CompilerOptions;
  compilerHost: ts.CompilerHost;
  vfs: VirtualFileSystem;
  packageByDir: ReadonlyMap<string, PackageDepIndex>;
  workspaceByName: ReadonlyMap<string, PackageDepIndex>;
  workspaceNames: ReadonlySet<string>;
}): ModuleResolutionResult {
  const {
    specifier,
    containingVirtualFile,
    containingRepoPath,
    compilerOptions,
    compilerHost,
    vfs,
    packageByDir,
    workspaceByName,
    workspaceNames,
  } = options;

  const tsResolved = ts.resolveModuleName(
    specifier,
    containingVirtualFile,
    compilerOptions,
    compilerHost,
  );

  let resolvedFileName = tsResolved.resolvedModule?.resolvedFileName ?? null;
  if (!resolvedFileName && workspaceNames.has(extractPackageNameFromSpecifier(specifier))) {
    resolvedFileName = resolveWorkspaceExportVirtualFile(
      specifier,
      workspaceByName,
      compilerOptions,
      compilerHost,
    );
  }

  if (resolvedFileName) {
    const classified = classifyVirtualPath(resolvedFileName);
    const pkgName = extractPackageNameFromSpecifier(specifier);
    const isExternalRepoDecl =
      tsResolved.resolvedModule?.isExternalLibraryImport === true ||
      (classified.root === 'REPO' && classified.repoPath.startsWith('node_modules/'));

    if (isExternalRepoDecl) {
      return {
        status: 'RESOLVED_EXTERNAL',
        reason: 'EXTERNAL_DECLARATION_RESOLVED',
        resolvedTargetPath: null,
        externalPackage: pkgName,
        declaredPackage: isDeclaredExternalPackage(pkgName, containingRepoPath, packageByDir)
          ? pkgName
          : null,
      };
    }

    if (
      classified.root === 'REPO' &&
      classified.repoPath.length > 0 &&
      vfs.fileExists(classified.virtualPath)
    ) {
      let reason: SemanticResolutionReason = 'RELATIVE_MODULE_RESOLVED';
      if (specifier.startsWith('#')) {
        reason = 'PACKAGE_IMPORT_RESOLVED';
      } else if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        reason = workspaceNames.has(pkgName) ? 'WORKSPACE_PACKAGE_RESOLVED' : 'PATH_ALIAS_RESOLVED';
      }
      return {
        status: 'RESOLVED_INTERNAL',
        reason,
        resolvedTargetPath: classified.repoPath,
        externalPackage: null,
        declaredPackage: null,
      };
    }

    if (classified.root === 'TS_LIB' && classified.libName.length > 0) {
      return {
        status: 'RESOLVED_EXTERNAL',
        reason: 'TS_LIB_DECLARATION',
        resolvedTargetPath: null,
        externalPackage: classified.libName,
        declaredPackage: null,
      };
    }
  }

  // Not resolved inside virtual repo snapshot — apply strict external evidence rules
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('#')) {
    return {
      status: 'UNRESOLVED',
      reason: 'UNRESOLVED_RELATIVE_MODULE',
      resolvedTargetPath: null,
      externalPackage: null,
      declaredPackage: null,
    };
  }

  if (BUILTIN_SET.has(specifier)) {
    return {
      status: 'RESOLVED_EXTERNAL',
      reason: 'NODE_BUILTIN_MODULE',
      resolvedTargetPath: null,
      externalPackage: specifier.startsWith('node:') ? specifier : `node:${specifier}`,
      declaredPackage: null,
    };
  }

  const pkgName = extractPackageNameFromSpecifier(specifier);

  // Workspace package that failed to resolve to an internal file must remain UNRESOLVED
  if (workspaceNames.has(pkgName)) {
    return {
      status: 'UNRESOLVED',
      reason: 'UNRESOLVED_WORKSPACE_PACKAGE',
      resolvedTargetPath: null,
      externalPackage: null,
      declaredPackage: null,
    };
  }

  // Manifest-declared dependency without .d.ts declarations: preserve declaredPackage
  // evidence without falsely claiming TS resolved the module or its exports.
  if (isDeclaredExternalPackage(pkgName, containingRepoPath, packageByDir)) {
    return {
      status: 'UNRESOLVED',
      reason: 'DECLARED_PACKAGE_DEPENDENCY',
      resolvedTargetPath: null,
      externalPackage: null,
      declaredPackage: pkgName,
    };
  }

  // Distinguish unconfigured/missing path alias vs undeclared bare specifier
  if (
    compilerOptions.paths &&
    Object.keys(compilerOptions.paths).some((pat) => specifier.startsWith(pat.replace(/\*.*$/, '')))
  ) {
    return {
      status: 'UNRESOLVED',
      reason: 'UNRESOLVED_PATH_ALIAS',
      resolvedTargetPath: null,
      externalPackage: null,
      declaredPackage: null,
    };
  }

  return {
    status: 'UNRESOLVED',
    reason: 'UNRESOLVED_BARE_SPECIFIER',
    resolvedTargetPath: null,
    externalPackage: null,
    declaredPackage: null,
  };
}

type AliasWalkResult =
  { status: 'RESOLVED'; symbol: ts.Symbol } | { status: 'CYCLE' } | { status: 'DEPTH_LIMIT' };

function followAliasChain(symbol: ts.Symbol, checker: ts.TypeChecker): AliasWalkResult {
  let current = symbol;
  const visited = new Set<ts.Symbol>();
  let hops = 0;

  while ((current.flags & ts.SymbolFlags.Alias) !== 0) {
    if (visited.has(current)) {
      return { status: 'CYCLE' };
    }
    if (hops >= MAX_ALIAS_HOPS) {
      return { status: 'DEPTH_LIMIT' };
    }
    visited.add(current);
    const next = checker.getAliasedSymbol(current);
    if (!next || next === current) {
      break;
    }
    current = next;
    hops += 1;
  }

  return { status: 'RESOLVED', symbol: current };
}

export interface ModuleExtractionOutput {
  moduleResolutions: ResolvedModuleBinding[];
  symbolEdges: ExtractedSemanticEdge[];
  diagnostics: SemanticSubprocessDiagnostic[];
  truncated: boolean;
}

export function extractModuleAndBindingEdges(options: {
  program: ts.Program;
  checker: ts.TypeChecker;
  vfs: VirtualFileSystem;
  compilerOptions: ts.CompilerOptions;
  compilerHost: ts.CompilerHost;
  configFiles: readonly SemanticConfigFileInput[];
  structuralSymbols: readonly SemanticStructuralSymbolRef[];
  maxEdgesPerFile: number;
}): ModuleExtractionOutput {
  const {
    program,
    checker,
    vfs,
    compilerOptions,
    compilerHost,
    configFiles,
    structuralSymbols,
    maxEdgesPerFile,
  } = options;

  const symbolIndex = new StructuralSymbolIndex(structuralSymbols);
  const { byDir: packageByDir, workspaceByName, workspaceNames } = buildPackageIndex(configFiles);

  const moduleResolutions: ResolvedModuleBinding[] = [];
  const symbolEdges: ExtractedSemanticEdge[] = [];
  const diagnostics: SemanticSubprocessDiagnostic[] = [];
  let truncated = false;

  const repoSourceFiles = program
    .getSourceFiles()
    .map((sf) => ({ sf, classified: classifyVirtualPath(sf.fileName) }))
    .filter((item) => item.classified.root === 'REPO' && item.classified.repoPath.length > 0)
    .sort((a, b) => {
      const pa = (a.classified as { repoPath: string }).repoPath;
      const pb = (b.classified as { repoPath: string }).repoPath;
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });

  for (const { sf, classified } of repoSourceFiles) {
    if (classified.root !== 'REPO') continue;
    const sourceFilePath = classified.repoPath;
    let fileEdgeCount = 0;
    let fileTruncated = false;

    const pushSymbolEdge = (
      edgeInput: Omit<ExtractedSemanticEdge, 'edgeId' | 'semanticSource'>,
    ) => {
      if (fileTruncated) return;
      if (fileEdgeCount >= maxEdgesPerFile) {
        fileTruncated = true;
        truncated = true;
        diagnostics.push({
          filePath: sourceFilePath,
          severity: 'ERROR',
          code: 'SEMANTIC_EDGE_LIMIT_EXCEEDED',
          message: `Semantic edge count exceeded limit ${maxEdgesPerFile} in '${sourceFilePath}'`,
          startLine: edgeInput.startLine,
          startColumn: edgeInput.startColumn,
        });
        return;
      }

      const edgeId = computeCanonicalSymbolEdgeId({
        sourceFilePath: edgeInput.sourceFilePath,
        sourceSymbolId: edgeInput.sourceSymbolId,
        edgeKind: edgeInput.edgeKind,
        resolutionStatus: edgeInput.resolutionStatus,
        targetFilePath: edgeInput.targetFilePath,
        targetSymbolId: edgeInput.targetSymbolId,
        externalPackage: edgeInput.externalPackage,
        rawName: edgeInput.rawName,
        startLine: edgeInput.startLine,
        startColumn: edgeInput.startColumn,
        endLine: edgeInput.endLine,
        endColumn: edgeInput.endColumn,
      });

      symbolEdges.push({
        ...edgeInput,
        edgeId,
        semanticSource: 'TS_COMPILER_API',
      });
      fileEdgeCount += 1;
    };

    const emitBoundSymbolEdge = (params: {
      siteNode: ts.Node;
      rawName: string;
      edgeKind: 'IMPORTS_SYMBOL' | 'RE_EXPORTS_SYMBOL';
      identNode: ts.Node;
      moduleResolution: ModuleResolutionResult | null;
      preferReason?: SemanticResolutionReason;
    }) => {
      const span = getNodeSpan1Based(params.siteNode, sf);
      const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
        sourceFilePath,
        span.startLine,
        span.startColumn,
      );

      const sym = checker.getSymbolAtLocation(params.identNode);
      if (!sym) {
        const hasExternalIdentity =
          params.moduleResolution?.status === 'RESOLVED_EXTERNAL' ||
          params.moduleResolution?.declaredPackage !== null;
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: hasExternalIdentity
            ? 'MISSING_EXTERNAL_TYPES'
            : params.moduleResolution?.status === 'UNRESOLVED'
              ? params.moduleResolution.reason
              : 'UNRESOLVED_EXPORT_BINDING',
          ...span,
        });
        return;
      }

      const walked = followAliasChain(sym, checker);
      if (walked.status === 'CYCLE') {
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: 'REEXPORT_CYCLE',
          ...span,
        });
        return;
      }
      if (walked.status === 'DEPTH_LIMIT') {
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: 'REEXPORT_DEPTH_LIMIT',
          ...span,
        });
        return;
      }

      const targetSym = walked.symbol;
      const decls = (targetSym.declarations ?? []).filter((d) => {
        // Ignore the import/export specifier itself if TypeChecker couldn't resolve past it
        return (
          !ts.isImportSpecifier(d) &&
          !ts.isImportClause(d) &&
          !ts.isNamespaceImport(d) &&
          !ts.isExportSpecifier(d)
        );
      });

      if (decls.length === 0) {
        const hasExternalIdentity =
          params.moduleResolution?.status === 'RESOLVED_EXTERNAL' ||
          params.moduleResolution?.declaredPackage !== null;
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: hasExternalIdentity
            ? 'MISSING_EXTERNAL_TYPES'
            : params.moduleResolution?.status === 'UNRESOLVED'
              ? params.moduleResolution.reason
              : 'UNRESOLVED_EXPORT_BINDING',
          ...span,
        });
        return;
      }

      // Check if declaration is in trusted TS lib
      const tsLibDecl = decls.find(
        (d) => classifyVirtualPath(d.getSourceFile().fileName).root === 'TS_LIB',
      );
      if (tsLibDecl) {
        const libClass = classifyVirtualPath(tsLibDecl.getSourceFile().fileName);
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: libClass.root === 'TS_LIB' ? libClass.libName : 'typescript-lib',
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_EXTERNAL',
          resolutionReason: 'TS_LIB_DECLARATION',
          ...span,
        });
        return;
      }

      // Check if declaration is an actual external .d.ts / ambient module declaration
      const externalDecl = decls.find((d) => {
        const sfClass = classifyVirtualPath(d.getSourceFile().fileName);
        if (sfClass.root !== 'REPO') return false;
        if (sfClass.repoPath.startsWith('node_modules/')) return true;
        return (
          params.moduleResolution?.status === 'RESOLVED_EXTERNAL' &&
          params.moduleResolution.externalPackage !== null
        );
      });
      if (
        externalDecl &&
        (params.moduleResolution?.externalPackage || params.moduleResolution?.declaredPackage)
      ) {
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage:
            params.moduleResolution.externalPackage ?? params.moduleResolution.declaredPackage,
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_EXTERNAL',
          resolutionReason: 'EXTERNAL_DECLARATION_RESOLVED',
          ...span,
        });
        return;
      }

      // Align declarations to persisted structural symbols
      const matchedTargets = new Map<string, { symbolId: string; filePath: string }>();
      let sawAmbiguous = false;

      for (const decl of decls) {
        const aligned = symbolIndex.alignDeclaration(decl);
        if (aligned.status === 'MATCHED') {
          matchedTargets.set(aligned.symbolId, {
            symbolId: aligned.symbolId,
            filePath: aligned.filePath,
          });
        } else if (aligned.status === 'AMBIGUOUS') {
          sawAmbiguous = true;
        }
      }

      if (sawAmbiguous || matchedTargets.size > 1) {
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'AMBIGUOUS',
          resolutionReason: 'AMBIGUOUS_DECLARATION',
          ...span,
        });
        return;
      }

      if (matchedTargets.size === 1) {
        const target = [...matchedTargets.values()][0]!;
        pushSymbolEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: target.filePath,
          targetSymbolId: target.symbolId,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason: params.preferReason ?? 'DIRECT_DECLARATION',
          ...span,
        });
        return;
      }

      // Module resolved internally, but declaration could not be mapped to a structural symbol
      pushSymbolEdge({
        edgeKind: params.edgeKind,
        sourceFilePath,
        sourceSymbolId,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: null,
        rawName: params.rawName,
        resolutionStatus: 'UNRESOLVED',
        resolutionReason: 'UNRESOLVED_SYMBOL_ALIGNMENT',
        ...span,
      });
    };

    // Track `export *` statements per file for export-star ambiguity detection
    const exportStarSites: Array<{
      node: ts.ExportDeclaration;
      specifier: string;
      resolution: ModuleResolutionResult;
    }> = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        if (ts.isStringLiteral(node.moduleSpecifier)) {
          const specifier = node.moduleSpecifier.text;
          const modSpan = getNodeSpan1Based(node.moduleSpecifier, sf);
          const modRes = resolveModuleSpecifierWithEvidence({
            specifier,
            containingVirtualFile: sf.fileName,
            containingRepoPath: sourceFilePath,
            compilerOptions,
            compilerHost,
            vfs,
            packageByDir,
            workspaceByName,
            workspaceNames,
          });

          moduleResolutions.push({
            sourceFilePath,
            rawSpecifier: specifier,
            resolutionStatus: modRes.status,
            resolutionReason: !node.importClause ? 'SIDE_EFFECT_IMPORT' : modRes.reason,
            resolvedTargetPath: modRes.resolvedTargetPath,
            externalPackage: modRes.externalPackage,
            declaredPackage: modRes.declaredPackage,
            ...modSpan,
          });

          const clause = node.importClause;
          if (clause) {
            if (clause.name) {
              emitBoundSymbolEdge({
                siteNode: clause.name,
                rawName: clause.name.text,
                edgeKind: 'IMPORTS_SYMBOL',
                identNode: clause.name,
                moduleResolution: modRes,
              });
            }
            if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
              for (const spec of clause.namedBindings.elements) {
                emitBoundSymbolEdge({
                  siteNode: spec,
                  rawName: spec.name.text,
                  edgeKind: 'IMPORTS_SYMBOL',
                  identNode: spec.name,
                  moduleResolution: modRes,
                  ...(spec.propertyName
                    ? { preferReason: 'ALIASED_EXPORT_RESOLVED' as const }
                    : {}),
                });
              }
            }
          }
        }
        return;
      }

      if (ts.isImportEqualsDeclaration(node)) {
        if (
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression)
        ) {
          const specifier = node.moduleReference.expression.text;
          const modSpan = getNodeSpan1Based(node.moduleReference.expression, sf);
          const modRes = resolveModuleSpecifierWithEvidence({
            specifier,
            containingVirtualFile: sf.fileName,
            containingRepoPath: sourceFilePath,
            compilerOptions,
            compilerHost,
            vfs,
            packageByDir,
            workspaceByName,
            workspaceNames,
          });
          moduleResolutions.push({
            sourceFilePath,
            rawSpecifier: specifier,
            resolutionStatus: modRes.status,
            resolutionReason: modRes.reason,
            resolvedTargetPath: modRes.resolvedTargetPath,
            externalPackage: modRes.externalPackage,
            declaredPackage: modRes.declaredPackage,
            ...modSpan,
          });
          emitBoundSymbolEdge({
            siteNode: node.name,
            rawName: node.name.text,
            edgeKind: 'IMPORTS_SYMBOL',
            identNode: node.name,
            moduleResolution: modRes,
          });
        }
        return;
      }

      if (ts.isExportDeclaration(node)) {
        let modRes: ModuleResolutionResult | null = null;
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const specifier = node.moduleSpecifier.text;
          const modSpan = getNodeSpan1Based(node.moduleSpecifier, sf);
          modRes = resolveModuleSpecifierWithEvidence({
            specifier,
            containingVirtualFile: sf.fileName,
            containingRepoPath: sourceFilePath,
            compilerOptions,
            compilerHost,
            vfs,
            packageByDir,
            workspaceByName,
            workspaceNames,
          });
          moduleResolutions.push({
            sourceFilePath,
            rawSpecifier: specifier,
            resolutionStatus: modRes.status,
            resolutionReason: modRes.reason,
            resolvedTargetPath: modRes.resolvedTargetPath,
            externalPackage: modRes.externalPackage,
            declaredPackage: modRes.declaredPackage,
            ...modSpan,
          });

          if (!node.exportClause) {
            exportStarSites.push({ node, specifier, resolution: modRes });
          }
        }

        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const spec of node.exportClause.elements) {
            emitBoundSymbolEdge({
              siteNode: spec,
              rawName: spec.name.text,
              edgeKind: 'RE_EXPORTS_SYMBOL',
              identNode: spec.propertyName ?? spec.name,
              moduleResolution: modRes,
              ...(spec.propertyName ? { preferReason: 'ALIASED_EXPORT_RESOLVED' as const } : {}),
            });
          }
        }
        return;
      }

      // Dynamic import(...)
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        const callSpan = getNodeSpan1Based(node, sf);
        if (arg && ts.isStringLiteral(arg)) {
          const specifier = arg.text;
          const modRes = resolveModuleSpecifierWithEvidence({
            specifier,
            containingVirtualFile: sf.fileName,
            containingRepoPath: sourceFilePath,
            compilerOptions,
            compilerHost,
            vfs,
            packageByDir,
            workspaceByName,
            workspaceNames,
          });
          moduleResolutions.push({
            sourceFilePath,
            rawSpecifier: specifier,
            resolutionStatus: modRes.status,
            resolutionReason: modRes.reason,
            resolvedTargetPath: modRes.resolvedTargetPath,
            externalPackage: modRes.externalPackage,
            declaredPackage: modRes.declaredPackage,
            ...callSpan,
          });
        } else {
          moduleResolutions.push({
            sourceFilePath,
            rawSpecifier: null,
            resolutionStatus: 'DYNAMIC',
            resolutionReason: 'DYNAMIC_SPECIFIER',
            resolvedTargetPath: null,
            externalPackage: null,
            declaredPackage: null,
            ...callSpan,
          });
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);

    // Detect `export *` ambiguity across multiple star re-exports in the same file
    if (exportStarSites.length > 1) {
      const exportSourcesByName = new Map<string, Set<string>>();
      for (const site of exportStarSites) {
        if (!site.node.moduleSpecifier) continue;
        const modSym = checker.getSymbolAtLocation(site.node.moduleSpecifier);
        if (!modSym) continue;
        for (const exp of checker.getExportsOfModule(modSym)) {
          if (exp.name === 'default') continue;
          const set = exportSourcesByName.get(exp.name) ?? new Set<string>();
          set.add(site.resolution.resolvedTargetPath ?? site.specifier);
          exportSourcesByName.set(exp.name, set);
        }
      }

      const ambiguousNames = [...exportSourcesByName.entries()]
        .filter(([, sources]) => sources.size > 1)
        .map(([name]) => name)
        .sort();

      if (ambiguousNames.length > 0) {
        for (const site of exportStarSites) {
          const span = getNodeSpan1Based(site.node, sf);
          const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
            sourceFilePath,
            span.startLine,
            span.startColumn,
          );
          for (const ambName of ambiguousNames) {
            pushSymbolEdge({
              edgeKind: 'RE_EXPORTS_SYMBOL',
              sourceFilePath,
              sourceSymbolId,
              targetFilePath: null,
              targetSymbolId: null,
              externalPackage: null,
              rawName: ambName,
              resolutionStatus: 'AMBIGUOUS',
              resolutionReason: 'AMBIGUOUS_EXPORT_STAR',
              ...span,
            });
          }
        }
      }
    }
  }

  return { moduleResolutions, symbolEdges, diagnostics, truncated };
}
