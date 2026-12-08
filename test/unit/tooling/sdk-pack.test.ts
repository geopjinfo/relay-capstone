import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const sdkDir = join(repo, 'packages', 'sdk');
const tsc = createRequire(join(repo, 'package.json')).resolve('typescript/bin/tsc');

const made: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)));
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Runs `pnpm sdk:pack`'s script; a failure keeps its output in the error. */
function pack(outDir: string): { status: number; stderr: string } {
  try {
    execFileSync(process.execPath, ['scripts/sdk-pack.mjs', outDir], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
    });
    return { status: 0, stderr: '' };
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'status' in err && 'stderr' in err) {
      return { status: Number(err.status), stderr: String(err.stderr) };
    }
    throw err;
  }
}

let tarball = '';
/** The tarball unpacked as a package manager would, in a project outside the repo. */
let project = '';
let installed = '';

beforeAll(() => {
  const out = tempDir('relay-sdk-pack-');
  const packed = pack(out);
  if (packed.status !== 0) throw new Error(`sdk:pack failed: ${packed.stderr}`);
  const name = readdirSync(out).find((n) => n.endsWith('.tgz'));
  if (name === undefined) throw new Error('sdk:pack wrote no tarball');
  tarball = join(out, name);

  project = tempDir('relay-sdk-consumer-');
  installed = join(project, 'node_modules', '@relay', 'sdk');
  mkdirSync(installed, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '-C', installed, '--strip-components=1']);
  // The tarball's one dependency and the Node types, linked from the repo's own install.
  symlinkSync(
    realpathSync(join(sdkDir, 'node_modules', 'openapi-fetch')),
    join(project, 'node_modules', 'openapi-fetch'),
  );
  mkdirSync(join(project, 'node_modules', '@types'));
  symlinkSync(
    realpathSync(join(repo, 'node_modules', '@types', 'node')),
    join(project, 'node_modules', '@types', 'node'),
  );
  writeFileSync(join(project, 'package.json'), '{ "type": "module", "private": true }\n');
}, 120_000);

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe('@relay/sdk tarball (REQ-503)', () => {
  it('REQ-503: holds the compiled JavaScript and declarations for every source file, the README and the licence files, and nothing else', () => {
    const listed = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => l.replace(/^package\//, ''))
      .sort();
    const compiled = filesUnder(join(sdkDir, 'src'))
      .filter((f) => f.endsWith('.ts'))
      .flatMap((f) => {
        const base = `dist/${f.slice(0, -'.ts'.length)}`;
        return [`${base}.d.ts`, `${base}.js`];
      });
    expect(listed).toEqual([...compiled, 'LICENSE', 'NOTICE', 'README.md', 'package.json'].sort());
  });

  it('REQ-503: its manifest drops the workspace source condition and keeps the licence and dependencies', () => {
    const source = readJson(join(sdkDir, 'package.json'));
    const manifest = readJson(join(installed, 'package.json'));
    expect(manifest).toMatchObject({
      name: '@relay/sdk',
      license: 'Apache-2.0',
      type: 'module',
      engines: { node: '>=22' },
      repository: { directory: 'packages/sdk' },
    });
    expect(manifest).toHaveProperty('exports', {
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
    });
    const text = JSON.stringify(manifest);
    expect(text).not.toContain('@relay/source');
    expect(manifest).not.toHaveProperty('private');
    expect(manifest).not.toHaveProperty('devDependencies');
    expect(source).toHaveProperty('dependencies');
    if (typeof source === 'object' && source !== null && 'dependencies' in source) {
      expect(manifest).toHaveProperty('dependencies', source.dependencies);
    }
  });

  it("REQ-503: carries the repo's Apache-2.0 LICENSE and a NOTICE that claims nothing from pack/", () => {
    expect(readFileSync(join(installed, 'LICENSE'), 'utf8')).toBe(
      readFileSync(join(repo, 'LICENSE'), 'utf8'),
    );
    const notice = readFileSync(join(installed, 'NOTICE'), 'utf8');
    expect(notice).toMatch(/^Relay TypeScript SDK\nCopyright 2026 George Joseph\n/);
    expect(notice).toContain('openapi-fetch (MIT licence)');
    expect(notice).not.toContain('pack/');
  });

  it('REQ-503: imports and builds a definition from a project outside the repo', () => {
    writeFileSync(
      join(project, 'use.mjs'),
      [
        "import { defineWorkflow, manual, notify, ref, createRelayClient } from '@relay/sdk';",
        "const def = defineWorkflow({ id: 'wf_out', name: 'Out', trigger: manual(), entry: 'n',",
        "  limits: { max_steps: 3 }, nodes: { n: notify({ channel: 'email', to: ref('trigger.body.to'), message: 'hi' }) },",
        '  edges: {} });',
        "createRelayClient({ baseUrl: 'http://localhost:8080' });",
        'process.stdout.write(JSON.stringify(def.nodes));',
      ].join('\n'),
    );
    const out = execFileSync(process.execPath, ['use.mjs'], { cwd: project, encoding: 'utf8' });
    expect(JSON.parse(out)).toEqual([
      {
        id: 'n',
        type: 'notify',
        params: { channel: 'email', to: '{{trigger.body.to}}', message: 'hi' },
        next: null,
      },
    ]);
  });

  it('REQ-503: the README quick start compiles against the installed declarations under strict settings', () => {
    const quickstart = readFileSync(join(sdkDir, 'examples', 'quickstart.ts'), 'utf8');
    writeFileSync(join(project, 'quickstart.ts'), quickstart);
    writeFileSync(
      join(project, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          types: ['node'],
          skipLibCheck: false,
        },
        files: ['quickstart.ts'],
      }),
    );
    const result = (() => {
      try {
        execFileSync(process.execPath, [tsc, '-p', project], { encoding: 'utf8' });
        return '';
      } catch (err) {
        return typeof err === 'object' && err !== null && 'stdout' in err
          ? String(err.stdout)
          : String(err);
      }
    })();
    expect(result).toBe('');
    // A wrong edge target is still a compile error from the packed declarations.
    writeFileSync(
      join(project, 'quickstart.ts'),
      quickstart.replace("finance_gate: 'notice' }", "finance_gate: 'nowhere' }"),
    );
    let failed = '';
    try {
      execFileSync(process.execPath, [tsc, '-p', project], { encoding: 'utf8' });
    } catch (err) {
      failed = typeof err === 'object' && err !== null && 'stdout' in err ? String(err.stdout) : '';
    }
    expect(failed).toContain(`error TS2322: Type '"nowhere"' is not assignable`);
  }, 120_000);

  it('REQ-503: refuses a folder holding other files or a file in place of the folder, and replaces an earlier tarball', () => {
    const crowded = tempDir('relay-sdk-crowded-');
    writeFileSync(join(crowded, 'keep.txt'), 'mine');
    const refused = pack(crowded);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("holds files that aren't sdk tarballs (keep.txt)");
    expect(readdirSync(crowded)).toEqual(['keep.txt']);

    const notAFolder = join(crowded, 'keep.txt');
    const onFile = pack(notAFolder);
    expect(onFile.status).toBe(1);
    expect(onFile.stderr).toContain('exists and is not a folder');
    expect(readFileSync(notAFolder, 'utf8')).toBe('mine');

    const earlier = tempDir('relay-sdk-earlier-');
    writeFileSync(join(earlier, 'relay-sdk-0.0.0-old.tgz'), 'stale');
    expect(pack(earlier).status).toBe(0);
    const left = readdirSync(earlier);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatch(/^relay-sdk-.*\.tgz$/);
    expect(readFileSync(join(earlier, left[0] ?? ''), 'utf8')).not.toBe('stale');
  }, 120_000);

  it('REQ-503: the README shows the quick start exactly as the compiled example', () => {
    const readme = readFileSync(join(sdkDir, 'README.md'), 'utf8');
    const quickstart = readFileSync(join(sdkDir, 'examples', 'quickstart.ts'), 'utf8');
    expect(readme).toContain(`\`\`\`ts\n${quickstart}\`\`\``);
    expect(readme).toContain('pnpm sdk:pack');
  });
});
