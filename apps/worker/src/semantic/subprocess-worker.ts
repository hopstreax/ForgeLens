import ts from 'typescript';
import {
  buildPackageIndex,
  extractModuleAndBindingEdges,
  resolveWorkspaceExportVirtualFile,
} from './module-resolver.js';
import { classifyVirtualPath, toVirtualRepoPath } from './path-utils.js';
import { extractCallAndReferenceEdges } from './reference-extractor.js';
import { SemanticEdgeCollector } from './semantic-collector.js';
import {
  getSemanticAdapterVersionInfo,
  MAX_SEMANTIC_STDIN_BYTES,
  type SemanticSubprocessDiagnostic,
  SemanticSubprocessRequestSchema,
  type SemanticSubprocessResponse,
} from './subprocess-contracts.js';
import { createVirtualCompilerHost, createVirtualFileSystem } from './virtual-host.js';

const MAX_EMITTED_DIAGNOSTICS = 200;

async function readBoundedStdin(maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Semantic worker stdin exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

function mapTsDiagnostic(diag: ts.Diagnostic): SemanticSubprocessDiagnostic {
  const severity: 'ERROR' | 'WARNING' | 'INFO' =
    diag.category === ts.DiagnosticCategory.Error
      ? 'ERROR'
      : diag.category === ts.DiagnosticCategory.Warning
        ? 'WARNING'
        : 'INFO';

  let filePath = '<tsconfig>';
  let startLine: number | null = null;
  let startColumn: number | null = null;

  if (diag.file) {
    const classified = classifyVirtualPath(diag.file.fileName);
    filePath =
      classified.root === 'REPO'
        ? classified.repoPath || '<repo>'
        : classified.root === 'TS_LIB'
          ? classified.libName
          : '<rejected>';
    if (diag.start !== undefined) {
      const lc = diag.file.getLineAndCharacterOfPosition(diag.start);
      startLine = lc.line + 1;
      startColumn = lc.character + 1;
    }
  }

  return {
    filePath,
    severity,
    code: `TS${diag.code}`,
    message: ts.flattenDiagnosticMessageText(diag.messageText, '\n').slice(0, 1000),
    startLine,
    startColumn,
  };
}

export function executeSemanticSubprocessRequest(rawJson: string): SemanticSubprocessResponse {
  const startedMs = Date.now();
  const parsedJson = JSON.parse(rawJson) as unknown;
  const request = SemanticSubprocessRequestSchema.parse(parsedJson);
  const versionInfo = getSemanticAdapterVersionInfo();

  if (versionInfo.semanticVersionHash !== request.expectedSemanticVersionHash) {
    throw new Error(
      `Semantic version mismatch: expected ${request.expectedSemanticVersionHash}, got ${versionInfo.semanticVersionHash}`,
    );
  }

  if (request.sourceFiles.length === 0) {
    return {
      projectKey: request.projectKey,
      versionInfo,
      status: 'SKIPPED',
      failureReason: null,
      programFileCount: 0,
      moduleResolutions: [],
      symbolEdges: [],
      diagnostics: [],
      durationMs: Math.max(0, Date.now() - startedMs),
    };
  }

  const vfsEntries = new Map<string, string>();
  for (const sf of request.sourceFiles) {
    vfsEntries.set(sf.path, sf.content);
  }
  for (const cfg of request.configFiles) {
    if (!vfsEntries.has(cfg.path)) {
      vfsEntries.set(cfg.path, cfg.content);
    }
  }

  const vfs = createVirtualFileSystem(vfsEntries);
  const normalizedOptions: ts.CompilerOptions = {
    ...(request.compilerOptions as ts.CompilerOptions),
    noEmit: true,
    typeRoots: [],
  };
  delete (normalizedOptions as Record<string, unknown>)['plugins'];

  const host = createVirtualCompilerHost(vfs, normalizedOptions);
  const { workspaceByName } = buildPackageIndex(request.configFiles);
  host.resolveModuleNames = (moduleNames, containingFile, _reused, _redirected, opts) =>
    moduleNames.map((spec) => {
      const res = ts.resolveModuleName(spec, containingFile, opts, host);
      if (res.resolvedModule) return res.resolvedModule;
      const wsFile = resolveWorkspaceExportVirtualFile(spec, workspaceByName, opts, host);
      if (wsFile) {
        return { resolvedFileName: wsFile, isExternalLibraryImport: false };
      }
      return undefined;
    });

  const rootNames = request.sourceFiles.map((sf) => toVirtualRepoPath(sf.path));
  const program = ts.createProgram(rootNames, normalizedOptions, host);

  const checker = program.getTypeChecker();
  const collector = new SemanticEdgeCollector(request.limits.maxEdgesPerFile);

  const moduleOutput = extractModuleAndBindingEdges({
    program,
    checker,
    vfs,
    compilerOptions: normalizedOptions,
    compilerHost: host,
    configFiles: request.configFiles,
    structuralSymbols: request.structuralSymbols,
    maxEdgesPerFile: request.limits.maxEdgesPerFile,
    collector,
  });

  extractCallAndReferenceEdges({
    program,
    checker,
    structuralSymbols: request.structuralSymbols,
    collector,
  });

  const rawDiags = [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getOptionsDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];

  const diagnostics = [...collector.getDiagnostics(), ...rawDiags.map(mapTsDiagnostic)].slice(
    0,
    MAX_EMITTED_DIAGNOSTICS,
  );

  const programFileCount = program
    .getSourceFiles()
    .filter((sf) => classifyVirtualPath(sf.fileName).root === 'REPO').length;

  return {
    projectKey: request.projectKey,
    versionInfo,
    status: collector.isTruncated ? 'DEGRADED' : 'FULL',
    failureReason: collector.isTruncated ? 'SEMANTIC_EDGE_LIMIT_EXCEEDED' : null,
    programFileCount,
    moduleResolutions: moduleOutput.moduleResolutions,
    symbolEdges: collector.getEdges(),
    diagnostics,
    durationMs: Math.max(0, Date.now() - startedMs),
  };
}

async function main(): Promise<void> {
  try {
    const rawBuf = await readBoundedStdin(MAX_SEMANTIC_STDIN_BYTES);
    const response = executeSemanticSubprocessRequest(rawBuf.toString('utf8'));
    const out = JSON.stringify(response);
    process.stdout.write(out, 'utf8', () => {
      process.exitCode = 0;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`, 'utf8', () => {
      process.exitCode = 2;
    });
  }
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  /subprocess-worker\.(js|ts)$/.test(process.argv[1]);

if (isEntrypoint) {
  void main();
}
