import ts from 'typescript';
import { classifyVirtualPath, toVirtualRepoPath } from './path-utils.js';
import {
  getSemanticAdapterVersionInfo,
  type SemanticSubprocessDiagnostic,
  SemanticSubprocessRequestSchema,
  type SemanticSubprocessResponse,
} from './subprocess-contracts.js';
import { createVirtualCompilerHost, createVirtualFileSystem } from './virtual-host.js';

const MAX_STDIN_BYTES = 32 * 1024 * 1024;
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
  const rootNames = request.sourceFiles.map((sf) => toVirtualRepoPath(sf.path));
  const program = ts.createProgram(rootNames, normalizedOptions, host);

  // Touch type checker to ensure program binding & type system initialize cleanly
  program.getTypeChecker();

  const rawDiags = [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getOptionsDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ].slice(0, MAX_EMITTED_DIAGNOSTICS);

  const diagnostics = rawDiags.map(mapTsDiagnostic);
  const programFileCount = program
    .getSourceFiles()
    .filter((sf) => classifyVirtualPath(sf.fileName).root === 'REPO').length;

  return {
    projectKey: request.projectKey,
    versionInfo,
    status: 'FULL',
    failureReason: null,
    programFileCount,
    diagnostics,
    durationMs: Math.max(0, Date.now() - startedMs),
  };
}

async function main(): Promise<void> {
  try {
    const rawBuf = await readBoundedStdin(MAX_STDIN_BYTES);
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
