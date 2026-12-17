import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SEMANTIC_RESOURCE_LIMITS } from '@forgelens/contracts';
import { describe, expect, it, vi } from 'vitest';
import { getSemanticAdapterVersionInfo, MAX_SEMANTIC_STDIN_BYTES } from './subprocess-contracts.js';
import {
  buildSanitizedSemanticEnv,
  runSemanticSubprocess,
  SemanticSubprocessError,
  terminateProcessTree,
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

  interface LinuxProcStat {
    state: string;
    startTime: string | null;
  }

  const readLinuxProcStat = async (pid: number): Promise<LinuxProcStat | null> => {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen === -1) {
        return null;
      }
      const fields = stat
        .slice(rparen + 2)
        .trim()
        .split(/\s+/);
      return {
        state: fields[0] ?? '',
        // Field 22 in proc(5) is starttime; after pid(1) and comm(2), state(3) is index 0
        startTime: fields[19] ?? null,
      };
    } catch {
      return null;
    }
  };

  const captureProcessStartTime = async (pid: number): Promise<string | null> => {
    if (process.platform !== 'linux') {
      return null;
    }
    const info = await readLinuxProcStat(pid);
    return info?.startTime ?? null;
  };

  const isProcessExecuting = async (
    pid: number,
    expectedStartTime: string | null,
  ): Promise<boolean> => {
    if (process.platform === 'linux') {
      const info = await readLinuxProcStat(pid);
      if (!info) {
        return false;
      }
      if (expectedStartTime !== null && info.startTime !== expectedStartTime) {
        // PID was reused by an unrelated process; original process is terminated
        return false;
      }
      // Zombie ('Z') and dead ('X') processes are no longer executing
      return info.state !== 'Z' && info.state !== 'X';
    }

    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const waitForProcessTermination = async (
    pid: number,
    expectedStartTime: string | null,
    timeoutMs = 2_000,
  ): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!(await isProcessExecuting(pid, expectedStartTime))) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return !(await isProcessExecuting(pid, expectedStartTime));
  };

  const runTreeTerminationCase = async (
    mode: 'cancel' | 'timeout' | 'parent-exits-on-sigterm',
  ): Promise<void> => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forgelens-tree-test-'));
    const pidFile = path.join(tmpDir, 'pids.json');
    const tmpPidFile = `${pidFile}.tmp`;
    const base = makeBaseRequest();

    const grandchildCode =
      mode === 'parent-exits-on-sigterm'
        ? 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 60000);'
        : 'setTimeout(() => {}, 60000);';

    const parentSigtermCode =
      mode === 'parent-exits-on-sigterm' ? 'process.on("SIGTERM", () => process.exit(0));' : '';

    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `const gc = spawn(process.execPath, ["-e", ${JSON.stringify(grandchildCode)}], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(tmpPidFile)}, JSON.stringify({ childPid: process.pid, grandchildPid: gc.pid }));`,
      `fs.renameSync(${JSON.stringify(tmpPidFile)}, ${JSON.stringify(pidFile)});`,
      parentSigtermCode,
      'setTimeout(() => {}, 60000);',
    ]
      .filter(Boolean)
      .join(' ');

    let pids: { childPid: number; grandchildPid: number } | null = null;
    let childStartTime: string | null = null;
    let grandchildStartTime: string | null = null;
    const terminated = { child: false, grandchild: false };

    try {
      const ac = new AbortController();
      const runPromise = runSemanticSubprocess({
        request: {
          ...base,
          limits: { ...base.limits, projectTimeoutMs: mode === 'timeout' ? 250 : 10_000 },
        },
        ...(mode !== 'timeout' ? { signal: ac.signal } : {}),
        commandOverride: {
          command: process.execPath,
          args: ['-e', childScript],
        },
      });

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const raw = await fs.readFile(pidFile, 'utf8');
          pids = JSON.parse(raw) as { childPid: number; grandchildPid: number };
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      expect(pids).not.toBeNull();

      childStartTime = await captureProcessStartTime(pids!.childPid);
      grandchildStartTime = await captureProcessStartTime(pids!.grandchildPid);

      if (mode === 'timeout') {
        await expect(runPromise).rejects.toMatchObject({ code: 'SEMANTIC_TIMEOUT' });
      } else {
        ac.abort();
        await expect(runPromise).rejects.toMatchObject({ code: 'SEMANTIC_CANCELLED' });
      }

      terminated.child = await waitForProcessTermination(pids!.childPid, childStartTime);
      expect(terminated.child).toBe(true);

      terminated.grandchild = await waitForProcessTermination(
        pids!.grandchildPid,
        grandchildStartTime,
      );
      expect(terminated.grandchild).toBe(true);
    } finally {
      if (pids) {
        const targets: Array<{ pid: number; startTime: string | null; confirmedDead: boolean }> = [
          { pid: pids.childPid, startTime: childStartTime, confirmedDead: terminated.child },
          {
            pid: pids.grandchildPid,
            startTime: grandchildStartTime,
            confirmedDead: terminated.grandchild,
          },
        ];
        for (const target of targets) {
          if (target.confirmedDead) {
            continue;
          }
          if (await isProcessExecuting(target.pid, target.startTime)) {
            try {
              process.kill(target.pid, 'SIGKILL');
            } catch {
              // Already terminated
            }
          }
        }
      }
      await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  };

  it('terminates both child and spawned grandchild process on cancellation', async () => {
    await runTreeTerminationCase('cancel');
  }, 15_000);

  it('terminates both child and spawned grandchild process on timeout', async () => {
    await runTreeTerminationCase('timeout');
  }, 15_000);

  it('terminates grandchild ignoring SIGTERM even after parent exits on cancellation', async () => {
    await runTreeTerminationCase('parent-exits-on-sigterm');
  }, 15_000);

  it('distinguishes ESRCH from EPERM during POSIX process-group termination', async () => {
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });

    const killSpy = vi.spyOn(process, 'kill');
    try {
      const makeFakeChild = (pid: number): ChildProcess => {
        const emitter = new EventEmitter() as unknown as ChildProcess;
        Object.assign(emitter, {
          pid,
          exitCode: null,
          signalCode: null,
          kill: vi.fn(() => true),
        });
        return emitter;
      };

      // ESRCH means the process group already vanished and must resolve cleanly
      killSpy.mockImplementationOnce(() => {
        const err = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        throw err;
      });
      await expect(terminateProcessTree(makeFakeChild(42424))).resolves.toBeUndefined();

      // EPERM must NOT silently fall back to child.kill() and report success
      const epermChild = makeFakeChild(42425);
      killSpy.mockImplementationOnce(() => {
        const err = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        throw err;
      });
      await expect(terminateProcessTree(epermChild)).rejects.toMatchObject({ code: 'EPERM' });
      expect(epermChild.kill).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      if (originalPlatformDescriptor) {
        Object.defineProperty(process, 'platform', originalPlatformDescriptor);
      }
    }
  });
});
