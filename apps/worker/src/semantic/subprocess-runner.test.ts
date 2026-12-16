import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SEMANTIC_RESOURCE_LIMITS } from '@forgelens/contracts';
import { describe, expect, it } from 'vitest';
import { getSemanticAdapterVersionInfo, MAX_SEMANTIC_STDIN_BYTES } from './subprocess-contracts.js';
import {
  buildSanitizedSemanticEnv,
  runSemanticSubprocess,
  SemanticSubprocessError,
} from './subprocess-runner.js';

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);

function makeBaseRequest() {
  const versionInfo = getSemanticAdapterVersionInfo();
  return {
    projectKey: 'tsconfig.json',
    configPath: 'tsconfig.json',
    expectedSemanticVersionHash: versionInfo.semanticVersionHash,
    compilerOptions: {
      strict: true,
      target: 9, // ES2022
    },
    sourceFiles: [
      {
        path: 'src/index.ts',
        objectSha: SHA_1,
        language: 'typescript' as const,
        content: 'export function add(a: number, b: number): number { return a + b; }\n',
      },
    ],
    configFiles: [{ path: 'tsconfig.json', objectSha: SHA_2, content: '{}' }],
    structuralSymbols: [],
    limits: { ...DEFAULT_SEMANTIC_RESOURCE_LIMITS, projectTimeoutMs: 15_000 },
  };
}

describe('Isolated Node.js semantic subprocess runner', () => {
  it('strips secrets from sanitized environment and runs TypeScript program in isolated child', async () => {
    const sanitized = buildSanitizedSemanticEnv({
      PATH: process.env['PATH'] ?? '',
      DATABASE_URL: 'postgresql://secret',
      REDIS_URL: 'redis://secret',
      GITHUB_TOKEN: 'ghp_secret',
      ANALYZER_INTERNAL_TOKEN: 'internal_secret',
      CUSTOM_API_KEY: 'sk-secret',
    });

    expect(sanitized['DATABASE_URL']).toBeUndefined();
    expect(sanitized['REDIS_URL']).toBeUndefined();
    expect(sanitized['GITHUB_TOKEN']).toBeUndefined();
    expect(sanitized['ANALYZER_INTERNAL_TOKEN']).toBeUndefined();
    expect(sanitized['CUSTOM_API_KEY']).toBeUndefined();
    expect(sanitized['NODE_ENV']).toBe('production');

    const res = await runSemanticSubprocess({ request: makeBaseRequest() });
    expect(res.status).toBe('FULL');
    expect(res.failureReason).toBeNull();
    expect(res.programFileCount).toBe(1);
    expect(res.diagnostics).toEqual([]);
  }, 20_000);

  it('proves spawned child process cannot observe stripped host secrets', async () => {
    const req = makeBaseRequest();
    const res = await runSemanticSubprocess({
      request: req,
      baseEnv: {
        PATH: process.env['PATH'] ?? '',
        DATABASE_URL: 'postgresql://secret',
        ANALYZER_INTERNAL_TOKEN: 'super_secret',
      },
      commandOverride: {
        command: process.execPath,
        args: [
          '-e',
          [
            'const hasSecret = Boolean(process.env.DATABASE_URL || process.env.ANALYZER_INTERNAL_TOKEN);',
            `const out = { projectKey: 'tsconfig.json', versionInfo: ${JSON.stringify(getSemanticAdapterVersionInfo())}, status: hasSecret ? 'DEGRADED' : 'FULL', failureReason: hasSecret ? 'LEAKED_ENV' : null, programFileCount: 0, diagnostics: [], durationMs: 1 };`,
            'process.stdout.write(JSON.stringify(out));',
          ].join(' '),
        ],
      },
    });
    expect(res.status).toBe('FULL');
    expect(res.failureReason).toBeNull();
  });

  it('enforces timeout, cancellation, spawn failure, invalid JSON, output caps, and version mismatch', async () => {
    const base = makeBaseRequest();

    // 1. Timeout + process termination
    await expect(
      runSemanticSubprocess({
        request: { ...base, limits: { ...base.limits, projectTimeoutMs: 150 } },
        commandOverride: {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000);'],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_TIMEOUT', retryable: true });

    // 2. Explicit cancellation
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(
      runSemanticSubprocess({
        request: base,
        signal: ac.signal,
        commandOverride: {
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 30000);'],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_CANCELLED', retryable: false });

    // 3. Spawn failure
    await expect(
      runSemanticSubprocess({
        request: base,
        commandOverride: { command: 'nonexistent-forgelens-node-bin', args: [] },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_SPAWN_FAILED' });

    // 4. Invalid JSON stdout
    await expect(
      runSemanticSubprocess({
        request: base,
        commandOverride: {
          command: process.execPath,
          args: ['-e', 'process.stdout.write("{bad");'],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_INVALID_RESPONSE' });

    // 5. Oversized stdout
    await expect(
      runSemanticSubprocess({
        request: { ...base, limits: { ...base.limits, maxStdoutBytes: 1024 } },
        commandOverride: {
          command: process.execPath,
          args: ['-e', 'process.stdout.write("x".repeat(4096));'],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_OUTPUT_LIMIT_EXCEEDED' });

    // 6. Oversized stderr bounded cleanly on non-zero exit
    await expect(
      runSemanticSubprocess({
        request: { ...base, limits: { ...base.limits, maxStderrBytes: 1024 } },
        commandOverride: {
          command: process.execPath,
          args: ['-e', 'process.stderr.write("e".repeat(4096)); process.exit(1);'],
        },
      }),
    ).rejects.toBeInstanceOf(SemanticSubprocessError);

    // 7. Version mismatch
    await expect(
      runSemanticSubprocess({
        request: { ...base, expectedSemanticVersionHash: 'f'.repeat(64) },
        commandOverride: {
          command: process.execPath,
          args: [
            '-e',
            `process.stdout.write(JSON.stringify({ projectKey: 'tsconfig.json', versionInfo: ${JSON.stringify(getSemanticAdapterVersionInfo())}, status: 'FULL', failureReason: null, programFileCount: 1, diagnostics: [], durationMs: 1 }));`,
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_VERSION_MISMATCH' });

    // 8. Pre-spawn oversized stdin rejection
    await expect(
      runSemanticSubprocess({
        request: {
          ...base,
          sourceFiles: [
            {
              path: 'src/huge.ts',
              objectSha: SHA_1,
              language: 'typescript',
              content: 'x'.repeat(MAX_SEMANTIC_STDIN_BYTES + 1024),
            },
          ],
        },
      }),
    ).rejects.toMatchObject({ code: 'SEMANTIC_INPUT_TOO_LARGE' });
  }, 20_000);

  it('terminates both child and spawned grandchild process on cancellation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-tree-test-'));
    const pidFile = path.join(tmpDir, 'pids.json');
    const base = makeBaseRequest();

    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000);"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }));`,
      'setTimeout(() => {}, 60000);',
    ].join(' ');

    try {
      const ac = new AbortController();
      const runPromise = runSemanticSubprocess({
        request: { ...base, limits: { ...base.limits, projectTimeoutMs: 10_000 } },
        signal: ac.signal,
        commandOverride: {
          command: process.execPath,
          args: ['-e', childScript],
        },
      });

      // Wait until child has spawned grandchild and written both PIDs
      let pids: { childPid: number; grandchildPid: number } | null = null;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const raw = await fs.readFile(pidFile, 'utf8');
          pids = JSON.parse(raw) as { childPid: number; grandchildPid: number };
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      expect(pids).not.toBeNull();

      ac.abort();
      await expect(runPromise).rejects.toMatchObject({ code: 'SEMANTIC_CANCELLED' });

      // Give OS a brief window to finalize process-table cleanup, then verify both PIDs are dead
      const checkDead = async (pid: number): Promise<boolean> => {
        for (let i = 0; i < 20; i += 1) {
          try {
            process.kill(pid, 0);
            await new Promise((r) => setTimeout(r, 25));
          } catch {
            return true;
          }
        }
        return false;
      };

      expect(await checkDead(pids!.childPid)).toBe(true);
      expect(await checkDead(pids!.grandchildPid)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }, 15_000);
});
