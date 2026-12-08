import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TSX = fileURLToPath(new URL('../../../../node_modules/.bin/tsx', import.meta.url));
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const KEY = `rly_test_${'a'.repeat(36)}`;

interface Exit {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Starts main.ts with `env`, writes `input` lines to stdin, and ends it once `done(stdout)` holds. */
function runMain(
  env: Readonly<Record<string, string>>,
  input: readonly unknown[],
  done: (stdout: string) => boolean,
): Promise<Exit> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [MAIN], {
      // Only what the server reads, so a key in the test runner's own env can't leak in.
      env: { PATH: process.env['PATH'] ?? '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => {
      stdout += b.toString('utf8');
      if (done(stdout)) child.kill('SIGTERM');
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    for (const msg of input) child.stdin.write(`${JSON.stringify(msg)}\n`);
  });
}

const lines = (text: string): unknown[] =>
  text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l): unknown => JSON.parse(l));
const field = (v: unknown, key: string): unknown =>
  typeof v === 'object' && v !== null ? Reflect.get(v, key) : undefined;

// Each case starts the server through tsx, a few seconds a run on a loaded machine.
describe('mcp server process (REQ-134)', () => {
  it('REQ-134: a bad config exits 1 with one fatal log line on stderr and nothing on stdout', async () => {
    const run = await runMain({ RELAY_API_KEY: 'not-a-key' }, [], () => false);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    const logs = lines(run.stderr);
    expect(logs).toHaveLength(1);
    expect(field(logs[0], 'level')).toBe(60);
    expect(String(field(logs[0], 'msg'))).toContain('RELAY_API_KEY');
    expect(run.stderr).not.toContain('not-a-key');
  }, 60_000);

  it('REQ-134: stdout carries only protocol frames and the logs go to stderr', async () => {
    const run = await runMain(
      {
        RELAY_API_KEY: KEY,
        RELAY_API_URL: 'http://127.0.0.1:9',
        MCP_WORKFLOW_ALLOWLIST: 'wf_expense_approval',
      },
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'main-test', version: '0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      ],
      (out) => lines(out).some((m) => field(m, 'id') === 2),
    );
    const frames = lines(run.stdout);
    for (const f of frames) expect(field(f, 'jsonrpc')).toBe('2.0');
    const tools = field(
      field(
        frames.find((f) => field(f, 'id') === 2),
        'result',
      ),
      'tools',
    );
    expect(Array.isArray(tools) && tools.length > 0).toBe(true);
    const logs = lines(run.stderr);
    expect(logs.map((l) => field(l, 'msg'))).toContain('relay mcp server on stdio');
    expect(run.stderr).not.toContain(KEY);
  }, 60_000);
});
