import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  classifyVirtualPath,
  normalizeRepoRelativePath,
  TRUSTED_TS_LIB_FILENAME_REGEX,
  VIRTUAL_REPO_ROOT,
  VIRTUAL_TS_LIB_ROOT,
} from './path-utils.js';

const require = createRequire(import.meta.url);

let cachedTrustedLibs: ReadonlyMap<string, string> | null = null;

/**
 * Loads only trusted `lib*.d.ts` declaration files from the pinned `typescript`
 * package directory. Rejects symlinks and non-matching files.
 */
export function loadTrustedTypeScriptLibs(): ReadonlyMap<string, string> {
  if (cachedTrustedLibs !== null) {
    return cachedTrustedLibs;
  }

  const tsEntry = require.resolve('typescript');
  const tsLibDir = path.dirname(tsEntry);
  const entries = fs.readdirSync(tsLibDir, { withFileTypes: true });
  const map = new Map<string, string>();

  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      continue;
    }
    if (!TRUSTED_TS_LIB_FILENAME_REGEX.test(entry.name)) {
      continue;
    }
    const fullPath = path.join(tsLibDir, entry.name);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      continue;
    }
    map.set(entry.name, fs.readFileSync(fullPath, 'utf8'));
  }

  cachedTrustedLibs = map;
  return map;
}

export interface VirtualFileSystem {
  readonly repoFiles: ReadonlyMap<string, string>;
  readonly trustedLibs: ReadonlyMap<string, string>;
  readonly repoDirectories: ReadonlySet<string>;
  readonly repoChildDirs: ReadonlyMap<string, readonly string[]>;
  fileExists(fileName: string): boolean;
  readFile(fileName: string): string | undefined;
  directoryExists(dirName: string): boolean;
  getDirectories(dirName: string): string[];
  realpath(fileName: string): string;
  readDirectory(
    rootDir: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    depth?: number,
  ): string[];
}

type TsMatchFilesFn = (
  path: string,
  extensions: readonly string[] | undefined,
  excludes: readonly string[] | undefined,
  includes: readonly string[] | undefined,
  useCaseSensitiveFileNames: boolean,
  currentDirectory: string,
  depth: number | undefined,
  getFileSystemEntries: (dirPath: string) => {
    files: readonly string[];
    directories: readonly string[];
  },
  realpath: (filePath: string) => string,
) => string[];

const tsMatchFiles = (ts as unknown as { matchFiles: TsMatchFilesFn }).matchFiles;

export function createVirtualFileSystem(
  repoEntries: ReadonlyMap<string, string> | ReadonlyArray<{ path: string; content: string }>,
  trustedLibs: ReadonlyMap<string, string> = loadTrustedTypeScriptLibs(),
): VirtualFileSystem {
  const repoFiles = new Map<string, string>();
  if (repoEntries instanceof Map) {
    for (const [rawPath, content] of repoEntries) {
      const norm = normalizeRepoRelativePath(rawPath);
      if (repoFiles.has(norm)) {
        throw new Error(`Duplicate virtual repository path: ${norm}`);
      }
      repoFiles.set(norm, content);
    }
  } else {
    for (const entry of repoEntries as ReadonlyArray<{ path: string; content: string }>) {
      const norm = normalizeRepoRelativePath(entry.path);
      if (repoFiles.has(norm)) {
        throw new Error(`Duplicate virtual repository path: ${norm}`);
      }
      repoFiles.set(norm, entry.content);
    }
  }

  const repoDirectories = new Set<string>(['']);
  const dirChildrenSets = new Map<string, Set<string>>();
  dirChildrenSets.set('', new Set<string>());

  for (const filePath of repoFiles.keys()) {
    const parts = filePath.split('/');
    let current = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let childSet = dirChildrenSets.get(current);
      if (!childSet) {
        childSet = new Set<string>();
        dirChildrenSets.set(current, childSet);
      }
      childSet.add(seg);
      current = current.length === 0 ? seg : `${current}/${seg}`;
      repoDirectories.add(current);
      if (!dirChildrenSets.has(current)) {
        dirChildrenSets.set(current, new Set<string>());
      }
    }
  }

  const repoChildDirs = new Map<string, readonly string[]>();
  for (const [dir, children] of dirChildrenSets) {
    repoChildDirs.set(dir, [...children].sort());
  }

  const allVirtualFilePaths = [
    ...[...repoFiles.keys()].sort().map((p) => `${VIRTUAL_REPO_ROOT}/${p}`),
    ...[...trustedLibs.keys()].sort().map((p) => `${VIRTUAL_TS_LIB_ROOT}/${p}`),
  ];

  const fileExists = (fileName: string): boolean => {
    const classified = classifyVirtualPath(fileName);
    if (classified.root === 'REPO') {
      return classified.repoPath.length > 0 && repoFiles.has(classified.repoPath);
    }
    if (classified.root === 'TS_LIB') {
      return classified.libName.length > 0 && trustedLibs.has(classified.libName);
    }
    return false;
  };

  const readFile = (fileName: string): string | undefined => {
    const classified = classifyVirtualPath(fileName);
    if (classified.root === 'REPO') {
      return classified.repoPath.length > 0 ? repoFiles.get(classified.repoPath) : undefined;
    }
    if (classified.root === 'TS_LIB') {
      return classified.libName.length > 0 ? trustedLibs.get(classified.libName) : undefined;
    }
    return undefined;
  };

  const directoryExists = (dirName: string): boolean => {
    const classified = classifyVirtualPath(dirName);
    if (classified.root === 'REPO') {
      return repoDirectories.has(classified.repoPath);
    }
    if (classified.root === 'TS_LIB') {
      return classified.libName === '';
    }
    return false;
  };

  const getDirectories = (dirName: string): string[] => {
    const classified = classifyVirtualPath(dirName);
    if (classified.root === 'REPO') {
      return [...(repoChildDirs.get(classified.repoPath) ?? [])];
    }
    return [];
  };

  const realpath = (fileName: string): string => {
    const classified = classifyVirtualPath(fileName);
    if (classified.root === 'REPO' || classified.root === 'TS_LIB') {
      return classified.virtualPath;
    }
    return fileName;
  };

  const readDirectory = (
    rootDir: string,
    extensions: readonly string[] | undefined,
    excludes: readonly string[] | undefined,
    includes: readonly string[] | undefined,
    depth?: number,
  ): string[] => {
    const classified = classifyVirtualPath(rootDir);
    if (classified.root !== 'REPO') {
      return [];
    }
    const baseVirtual = classified.virtualPath;
    const prefix = baseVirtual === VIRTUAL_REPO_ROOT ? `${VIRTUAL_REPO_ROOT}/` : `${baseVirtual}/`;
    const candidates = allVirtualFilePaths.filter(
      (p) => p.startsWith(prefix) && p.startsWith(`${VIRTUAL_REPO_ROOT}/`),
    );

    const matched = tsMatchFiles(
      baseVirtual,
      extensions,
      excludes,
      includes,
      true,
      baseVirtual,
      depth,
      (dirPath) => {
        const dirClass = classifyVirtualPath(dirPath);
        if (dirClass.root !== 'REPO') {
          return { files: [], directories: [] };
        }
        const dirPrefix = dirClass.repoPath.length === 0 ? '' : `${dirClass.repoPath}/`;
        const files: string[] = [];
        for (const repoKey of repoFiles.keys()) {
          if (repoKey.startsWith(dirPrefix)) {
            const rest = repoKey.slice(dirPrefix.length);
            if (!rest.includes('/')) {
              files.push(rest);
            }
          }
        }
        return {
          files: files.sort(),
          directories: getDirectories(dirPath),
        };
      },
      (p) => realpath(p),
    );

    // Ensure only files under the requested virtual root are ever returned
    return matched.filter((m) => candidates.includes(m) || m.startsWith(prefix)).sort();
  };

  return {
    repoFiles,
    trustedLibs,
    repoDirectories,
    repoChildDirs,
    fileExists,
    readFile,
    directoryExists,
    getDirectories,
    realpath,
    readDirectory,
  };
}

export function createVirtualParseConfigHost(vfs: VirtualFileSystem): ts.ParseConfigHost {
  return {
    useCaseSensitiveFileNames: true,
    fileExists: (fileName) => vfs.fileExists(fileName),
    readFile: (fileName) => vfs.readFile(fileName),
    readDirectory: (rootDir, extensions, excludes, includes, depth) =>
      vfs.readDirectory(rootDir, extensions, excludes, includes, depth),
  };
}

export function createVirtualCompilerHost(
  vfs: VirtualFileSystem,
  compilerOptions: ts.CompilerOptions,
): ts.CompilerHost {
  const languageVersion = compilerOptions.target ?? ts.ScriptTarget.ES2022;

  return {
    getSourceFile: (fileName, targetOrOptions, onError) => {
      const classified = classifyVirtualPath(fileName);
      if (classified.root === 'REJECTED') {
        onError?.(classified.reason);
        return undefined;
      }
      const text = vfs.readFile(classified.virtualPath);
      if (text === undefined) {
        return undefined;
      }
      return ts.createSourceFile(classified.virtualPath, text, targetOrOptions, true);
    },
    getDefaultLibLocation: () => VIRTUAL_TS_LIB_ROOT,
    getDefaultLibFileName: (options) =>
      `${VIRTUAL_TS_LIB_ROOT}/${ts.getDefaultLibFileName(options)}`,
    writeFile: (fileName) => {
      throw new Error(
        `VirtualCompilerHost is strictly read-only; unexpected emit attempt to '${fileName}'`,
      );
    },
    getCurrentDirectory: () => VIRTUAL_REPO_ROOT,
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (fileName) => vfs.fileExists(fileName),
    readFile: (fileName) => vfs.readFile(fileName),
    directoryExists: (dirName) => vfs.directoryExists(dirName),
    getDirectories: (dirName) => vfs.getDirectories(dirName),
    realpath: (fileName) => vfs.realpath(fileName),
    readDirectory: (rootDir, extensions, excludes, includes, depth) =>
      vfs.readDirectory(rootDir, extensions, excludes, includes, depth),
    getEnvironmentVariable: () => undefined,
    // Ensure TS uses our virtual languageVersion default if needed
    ...(languageVersion !== undefined ? {} : {}),
  };
}
