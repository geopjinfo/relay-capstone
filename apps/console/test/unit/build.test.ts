import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProxyOptions } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { CONTRACT_ROUTES, consoleConfig } from '../../vite.config.js';

const consoleDir = fileURLToPath(new URL('../..', import.meta.url));
const outDir = mkdtempSync(join(tmpdir(), 'relay-console-'));
afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe('console build', () => {
  it('REQ-042: vite build emits the console', () => {
    const vite = join(consoleDir, 'node_modules', 'vite', 'bin', 'vite.js');
    execFileSync(process.execPath, [vite, 'build', '--outDir', outDir, '--emptyOutDir'], {
      cwd: consoleDir,
      stdio: 'pipe',
    });
    const html = readFileSync(join(outDir, 'index.html'), 'utf8');
    expect(html).toMatch(/<script type="module"[^>]+src="[^"]+\.js"/);
    expect(existsSync(join(outDir, 'assets'))).toBe(true);
  }, 60_000);

  it('REQ-042: dev server proxies the contract routes to the api unchanged', () => {
    const proxy: Record<string, string | ProxyOptions> = consoleConfig.server?.proxy ?? {};
    expect(Object.keys(proxy).sort()).toEqual(['/approvals', '/hooks', '/runs', '/workflows']);
    for (const route of CONTRACT_ROUTES) {
      const entry = proxy[route];
      expect(typeof entry === 'object' ? entry.target : entry).toBe('http://localhost:8080');
      expect(typeof entry === 'object' ? entry.rewrite : undefined).toBeUndefined();
    }
    expect(consoleConfig.server?.port).toBe(5173);
  });
});
