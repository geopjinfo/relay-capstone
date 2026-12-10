import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// REQ-486 part six (D-1718): the hosted trial on a VPS that runs other services too.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? { ...v } : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? Array.from<unknown>(v) : []);

const TOKENS = {
  RELAY_DEMO_TOKEN: 'x'.repeat(43),
  RELAY_CHAOS_TOKEN: 'c'.repeat(40),
  CHAOS_GATE_TOKEN: 'g'.repeat(40),
  RELAY_DEMO_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
  RELAY_DEMO_GITHUB_TOKEN: 'h'.repeat(40),
  RELAY_VPS_POSTGRES_PASSWORD: 'p'.repeat(64),
};
const VPS = 'deploy/hosted-trial/vps/compose.vps.yaml';
const PROXY_NET = 'deploy/hosted-trial/vps/compose.vps-proxy-network.yaml';

// The gate exports COMPOSE_PROJECT_NAME and COMPOSE_FILE for its own stack; either would override
// the files and project name this test reads.
const hostEnv = { ...process.env };
delete hostEnv['COMPOSE_PROJECT_NAME'];
delete hostEnv['COMPOSE_FILE'];

function config(extra: readonly string[], profiles: readonly string[], env = {}) {
  const out = execFileSync(
    'docker',
    [
      'compose',
      ...['compose.yaml', 'compose.demo.yaml', VPS, ...extra].flatMap((f) => ['-f', f]),
      ...profiles.flatMap((p) => ['--profile', p]),
      'config',
      '--format',
      'json',
    ],
    { cwd: repoRoot, encoding: 'utf8', env: { ...hostEnv, ...TOKENS, ...env } },
  );
  return record(JSON.parse(out));
}

const trial = config([], ['demo']);
const services = record(trial['services']);
const service = (name: string) => record(services[name]);
const ONE_SHOT = new Set(['migrate', 'demo-secrets']);

describe('REQ-486: the hosted trial on a shared VPS', () => {
  it('REQ-486: runs as its own project, network and volume, with its own Postgres', () => {
    expect(trial['name']).toBe('relay-trial');
    expect(record(record(trial['networks'])['default'])['name']).toBe('relay-trial_default');
    expect(Object.keys(record(trial['volumes']))).toEqual(['pgdata']);
    expect(list(service('postgres')['volumes']).map((v) => record(v)['source'])).toEqual([
      'pgdata',
    ]);
    // Every app talks to the stack's own Postgres by its service name, never the host's.
    for (const name of ['api', 'worker', 'chaos', 'migrate', 'demo-secrets'])
      expect(String(record(service(name)['environment'])['DATABASE_URL']), name).toMatch(
        /@postgres:5432\//,
      );
  });

  it('REQ-486: the trial’s Postgres uses the password deploy.sh made, never the core relay:relay', () => {
    const password = TOKENS.RELAY_VPS_POSTGRES_PASSWORD;
    expect(record(service('postgres')['environment'])['POSTGRES_PASSWORD']).toBe(password);
    const urls = Object.entries(services).flatMap(([name, svc]) =>
      Object.entries(record(record(svc)['environment']))
        .filter(([, value]) => String(value).startsWith('postgres://'))
        .map(([key, value]) => [`${name}.${key}`, String(value)] as const),
    );
    expect(urls.map(([key]) => key).sort()).toEqual([
      'api.DATABASE_PURGE_URL',
      'api.DATABASE_URL',
      'chaos.DATABASE_URL',
      'demo-secrets.DATABASE_URL',
      'migrate.DATABASE_URL',
      'worker.DATABASE_URL',
    ]);
    for (const [key, url] of urls)
      expect(url, key).toBe(`postgres://relay:${password}@postgres:5432/relay`);
    expect(() => config([], ['demo'], { RELAY_VPS_POSTGRES_PASSWORD: '' })).toThrow(
      /RELAY_VPS_POSTGRES_PASSWORD/,
    );
  });

  it('REQ-486: publishes nothing but the edge, on loopback', () => {
    const published = Object.entries(services).flatMap(([name, s]) =>
      list(record(s)['ports']).map(
        (p) => `${name} ${String(record(p)['host_ip'])}:${String(record(p)['published'])}`,
      ),
    );
    expect(published).toEqual(['demo-edge 127.0.0.1:18088']);
    const withSite = record(config([], ['demo', 'site'])['services']);
    expect(list(record(withSite['site'])['ports']).map((p) => record(p)['host_ip'])).toEqual([
      '127.0.0.1',
    ]);
  });

  it('REQ-486: caps memory and CPU on every service, and restarts the long-running ones', () => {
    const all = { ...services, site: record(config([], ['demo', 'site'])['services'])['site'] };
    for (const [name, s] of Object.entries(all)) {
      const limits = record(record(record(record(s)['deploy'])['resources'])['limits']);
      expect(Number(limits['memory']), name).toBeGreaterThan(0);
      expect(Number(limits['cpus']), name).toBeGreaterThan(0);
      if (!ONE_SHOT.has(name)) expect(record(s)['restart'], name).toBe('unless-stopped');
    }
    expect(record(service('worker')['deploy'])['replicas']).toBe(2);
  });

  it('REQ-486: never mounts the Docker socket, so there is no gate and no kill switch', () => {
    expect(Object.keys(services)).not.toContain('chaos-gate');
    for (const [name, s] of Object.entries(services))
      for (const v of list(record(s)['volumes']))
        expect(String(record(v)['source']), name).not.toContain('docker.sock');
    expect(Object.keys(record(service('chaos')['environment']))).not.toContain('CHAOS_GATE_TOKEN');
    expect(Object.keys(record(service('chaos')['depends_on'])).sort()).toEqual([
      'mock-world',
      'postgres',
    ]);
    // No profile deploy.sh turns on starts the gate.
    const script = read('deploy/hosted-trial/vps/deploy.sh');
    const profiles = [...script.matchAll(/--profile (\w[\w-]*)/g)].map((m) => m[1]);
    expect([...new Set(profiles)].sort()).toEqual(['demo', 'site']);
    // Nothing is left on the gate's internal network, so it isn't made.
    expect(Object.keys(record(trial['networks']))).toEqual(['default']);
  });

  it('REQ-486: the edge is the hosted one, reading the visitor past the host proxy', () => {
    const edge = service('demo-edge');
    expect(list(edge['volumes']).map((v) => record(v)['source'])).toEqual([
      join(repoRoot, 'deploy/hosted-trial/edge.Caddyfile'),
    ]);
    expect(record(edge['environment'])).toEqual({
      PORT: '8088',
      RELAY_API_HOST: 'api',
      RELAY_CHAOS_HOST: 'chaos',
      RELAY_EDGE_TRUSTED_PROXIES: 'private_ranges',
    });
    // Behind a CDN the operator adds its ranges.
    const cdn = config([], ['demo'], {
      RELAY_EDGE_TRUSTED_PROXIES: 'private_ranges 173.245.48.0/20',
    });
    expect(record(record(record(cdn['services'])['demo-edge'])['environment'])).toMatchObject({
      RELAY_EDGE_TRUSTED_PROXIES: 'private_ranges 173.245.48.0/20',
    });
  });

  it('REQ-486: builds images of its own, and a label-reading Traefik routes only the edge', () => {
    const all = record(config([], ['demo', 'site'])['services']);
    const built = Object.entries(all)
      .filter(([, s]) => String(record(s)['image']).startsWith('relay'))
      .map(([name, s]) => `${name} ${String(record(s)['image'])}`)
      .sort();
    expect(built).toEqual([
      'api relay-trial-api:local',
      'chaos relay-trial-chaos:local',
      'demo-secrets relay-trial-api:local',
      'migrate relay-trial-worker:local',
      'site relay-trial-site:local',
      'worker relay-trial-worker:local',
    ]);
    for (const [name, s] of Object.entries(all))
      expect(record(record(s)['labels'])['traefik.enable'], name).toBe('false');
  });

  it('REQ-486: a proxy in a container reaches the edge on its own network, with Traefik labels', () => {
    const viaNet = config([PROXY_NET], ['demo'], {
      RELAY_VPS_PROXY_NETWORK: 'proxy-net',
      RELAY_VPS_DOMAIN: 'trial.example.com',
    });
    const edge = record(record(viaNet['services'])['demo-edge']);
    expect(record(record(edge['networks'])['proxy'])['aliases']).toEqual(['relay-trial-edge']);
    expect(record(record(viaNet['networks'])['proxy'])).toMatchObject({
      name: 'proxy-net',
      external: true,
    });
    expect(record(edge['labels'])).toMatchObject({
      'traefik.enable': 'true',
      'traefik.docker.network': 'proxy-net',
      'traefik.http.routers.relay-trial.rule': 'Host(`trial.example.com`)',
      'traefik.http.services.relay-trial.loadbalancer.server.port': '8088',
    });
  });

  it('REQ-486: the proxy snippets forward to the loopback edge and append the visitor', () => {
    const nginx = read('deploy/hosted-trial/vps/proxy/nginx.conf');
    expect(nginx).toContain('proxy_pass http://127.0.0.1:18088;');
    expect(nginx).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    expect(nginx).toContain('proxy_buffering off;');
    expect(read('deploy/hosted-trial/vps/proxy/Caddyfile')).toMatch(
      /reverse_proxy 127\.0\.0\.1:18088/,
    );
    expect(read('deploy/hosted-trial/vps/proxy/traefik.yml')).toContain(
      'url: http://127.0.0.1:18088',
    );
  });
});

describe('REQ-486: deploy.sh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-vps-'));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  // Stand-ins that record their arguments, so the script runs without Docker or a network.
  const fake = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  fake(
    'docker',
    `if [ "$2" = version ]; then echo 2.29.1; exit 0; fi\necho "$@" >> "${dir}/docker.log"`,
  );
  fake('curl', 'exit 0');
  const run = (args: readonly string[], env: Record<string, string> = {}) =>
    execFileSync('bash', ['deploy/hosted-trial/vps/deploy.sh', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { PATH: `${dir}:${String(process.env.PATH)}`, HOME: dir, ...env },
    });

  it('REQ-486: makes the secrets once, readable by its owner only, and keeps them', () => {
    const envFile = join(dir, 'trial.env');
    run(['status'], { RELAY_VPS_ENV: envFile });
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    const first = readFileSync(envFile, 'utf8');
    for (const key of [
      'RELAY_DEMO_TOKEN',
      'RELAY_CHAOS_TOKEN',
      'RELAY_DEMO_SECRETS_KEK',
      'RELAY_DEMO_GITHUB_TOKEN',
      'CHAOS_GATE_TOKEN',
    ])
      expect(first, key).toMatch(new RegExp(`^${key}=[A-Za-z0-9+/]{43}=$`, 'm'));
    expect(first).toMatch(/^RELAY_VPS_POSTGRES_PASSWORD=[0-9a-f]{64}$/m);
    run(['status'], { RELAY_VPS_ENV: envFile });
    expect(readFileSync(envFile, 'utf8')).toBe(first);
  });

  it('REQ-486: runs one project from the three files, and down keeps the database', () => {
    const envFile = join(dir, 'down.env');
    rmSync(join(dir, 'docker.log'), { force: true });
    run(['down'], { RELAY_VPS_ENV: envFile });
    const calls = readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n');
    expect(calls).toEqual([
      `compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} --profile demo down --remove-orphans`,
    ]);
  });

  it('REQ-486: adds the site and the proxy network only when asked', () => {
    const envFile = join(dir, 'site.env');
    run(['status'], { RELAY_VPS_ENV: envFile });
    writeFileSync(
      envFile,
      readFileSync(envFile, 'utf8')
        .replace('RELAY_VPS_SITE_URL=', 'RELAY_VPS_SITE_URL=https://relay.example.com')
        .replace('RELAY_VPS_PROXY_NETWORK=', 'RELAY_VPS_PROXY_NETWORK=proxy-net')
        .replace('RELAY_VPS_DOMAIN=', 'RELAY_VPS_DOMAIN=trial.example.com'),
    );
    rmSync(join(dir, 'docker.log'), { force: true });
    run(['down'], { RELAY_VPS_ENV: envFile });
    expect(readFileSync(join(dir, 'docker.log'), 'utf8').trim()).toBe(
      `compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} -f ${PROXY_NET} --profile demo --profile site down --remove-orphans`,
    );
  });

  it('REQ-486: up builds one image at a time, starts and waits, then checks the edge', () => {
    const envFile = join(dir, 'up.env');
    rmSync(join(dir, 'docker.log'), { force: true });
    fake(
      'docker',
      `if [ "$2" = version ]; then echo 2.29.1; exit 0; fi\necho "PARALLEL=$COMPOSE_PARALLEL_LIMIT $*" >> "${dir}/docker.log"`,
    );
    const out = run(['up', '--build'], { RELAY_VPS_ENV: envFile });
    const base = `compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} --profile demo`;
    expect(readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n')).toEqual([
      `PARALLEL=1 ${base} build`,
      `PARALLEL= ${base} up -d --wait postgres`,
      `PARALLEL= ${base} exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
      `PARALLEL= ${base} up -d --wait --remove-orphans`,
    ]);
    expect(out).toContain('Trial is up: http://127.0.0.1:18088/ready answers 200');
    // The env file names every setting the operator may change.
    const env = readFileSync(envFile, 'utf8');
    for (const key of [
      'RELAY_VPS_EDGE_PORT',
      'RELAY_EDGE_TRUSTED_PROXIES',
      'RELAY_VPS_SITE_URL',
      'RELAY_VPS_TRY_URL',
      'RELAY_VPS_PROXY_NETWORK',
      'RELAY_VPS_DOMAIN',
      'RELAY_VPS_TRAEFIK_ENTRYPOINT',
      'RELAY_VPS_TRAEFIK_RESOLVER',
    ])
      expect(env, key).toMatch(new RegExp(`^${key}=`, 'm'));
  });

  it('REQ-486: sets the Postgres password on every up through stdin, adds one to an older env file, and refuses a weak one', () => {
    const envFile = join(dir, 'pg.env');
    run(['status'], { RELAY_VPS_ENV: envFile });
    const password = /^RELAY_VPS_POSTGRES_PASSWORD=(.+)$/m.exec(readFileSync(envFile, 'utf8'))?.[1];
    expect(password).toMatch(/^[0-9a-f]{64}$/);
    fake(
      'docker',
      [
        'if [ "$2" = version ]; then echo 2.29.1; exit 0; fi',
        `case "$*" in *" exec "*) cat > "${dir}/stdin.log" ;; esac`,
        `echo "$*" >> "${dir}/docker.log"`,
      ].join('\n'),
    );
    rmSync(join(dir, 'docker.log'), { force: true });
    run(['up', '--build'], { RELAY_VPS_ENV: envFile });
    expect(readFileSync(join(dir, 'stdin.log'), 'utf8')).toBe(
      `ALTER ROLE relay PASSWORD '${password ?? ''}';\n`,
    );
    expect(readFileSync(join(dir, 'docker.log'), 'utf8')).not.toContain(password ?? '');
    // An env file from before the password gets one, kept on later runs.
    const old = join(dir, 'old.env');
    writeFileSync(
      old,
      readFileSync(envFile, 'utf8').replace(/^RELAY_VPS_POSTGRES_PASSWORD=.*\n/m, ''),
      { mode: 0o600 },
    );
    expect(run(['status'], { RELAY_VPS_ENV: old })).toContain('Added RELAY_VPS_POSTGRES_PASSWORD');
    const added = readFileSync(old, 'utf8');
    expect(added).toMatch(/^RELAY_VPS_POSTGRES_PASSWORD=[0-9a-f]{64}$/m);
    run(['status'], { RELAY_VPS_ENV: old });
    expect(readFileSync(old, 'utf8')).toBe(added);
    writeFileSync(
      old,
      added.replace(/^RELAY_VPS_POSTGRES_PASSWORD=.*$/m, 'RELAY_VPS_POSTGRES_PASSWORD=relay'),
    );
    expect(() => run(['status'], { RELAY_VPS_ENV: old })).toThrow(/24 or more/);
    writeFileSync(
      old,
      added.replace(
        /^RELAY_VPS_POSTGRES_PASSWORD=.*$/m,
        `RELAY_VPS_POSTGRES_PASSWORD=${'a'.repeat(30)}@x`,
      ),
    );
    expect(() => run(['status'], { RELAY_VPS_ENV: old })).toThrow(/24 or more/);
  });

  it('REQ-486: refuses a Compose too old for the override tags, or one it cannot read', () => {
    fake('docker', 'echo 2.20.3');
    expect(() => run(['status'], { RELAY_VPS_ENV: join(dir, 'old.env') })).toThrow(
      /2\.24 or later/,
    );
    fake('docker', 'echo dev-build');
    expect(() => run(['status'], { RELAY_VPS_ENV: join(dir, 'odd.env') })).toThrow(
      /can't read the docker compose version/,
    );
  });

  it('REQ-486: keeps the secrets file outside the repository', () => {
    expect(() => run(['status'], { RELAY_VPS_ENV: 'trial.env' })).toThrow(/absolute path/);
  });

  describe('pulling the images CI built (D-1845)', () => {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    // A docker that answers `image inspect` with the revision the test picks.
    const pullingDocker = () => {
      fake(
        'docker',
        [
          'if [ "$2" = version ]; then echo 2.29.1; exit 0; fi',
          'if [ "$1" = image ]; then',
          '  case "$5" in *worker*) if [ -n "$FAKE_REV_WORKER" ]; then echo "$FAKE_REV_WORKER"; exit 0; fi ;; esac',
          '  echo "$FAKE_REV"; exit 0',
          'fi',
          `echo "$RELAY_TRIAL_IMAGES:$RELAY_TRIAL_TAG $*" >> "${dir}/docker.log"`,
        ].join('\n'),
      );
    };
    const calls = () => readFileSync(join(dir, 'docker.log'), 'utf8').trim().split('\n');

    it('REQ-486: up pulls the trial images from GHCR, checks they match the checkout, and never builds', () => {
      pullingDocker();
      rmSync(join(dir, 'docker.log'), { force: true });
      const env = { RELAY_VPS_ENV: join(dir, 'pull.env'), FAKE_REV: head };
      run(['up'], env);
      const g = 'ghcr.io/geopjinfo/relay-trial';
      // trial names the commit through the api; every image is then pulled by that commit.
      expect(calls()).toEqual([
        `: pull ${g}-api:trial`,
        `: pull ${g}-api:sha-${head}`,
        `: pull ${g}-worker:sha-${head}`,
        `: pull ${g}-chaos:sha-${head}`,
        `${g}:sha-${head} compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} --profile demo up -d --wait postgres`,
        `${g}:sha-${head} compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} --profile demo exec -T postgres psql -q -v ON_ERROR_STOP=1 -U relay -d relay`,
        `${g}:sha-${head} compose -p relay-trial -f compose.yaml -f compose.demo.yaml -f ${VPS} --profile demo up -d --wait --remove-orphans --no-build`,
      ]);
    });

    it('REQ-486: refuses images older than an image change in the checkout, or from a commit it lacks', () => {
      pullingDocker();
      const envFile = join(dir, 'stale.env');
      // The commit before the newest change to apps/: the checkout has changed the images since.
      const stale = git('rev-parse', `${git('log', '-1', '--format=%H', '--', 'apps')}~1`);
      expect(() => run(['up'], { RELAY_VPS_ENV: envFile, FAKE_REV: stale })).toThrow(
        /changed the images since/,
      );
      expect(() => run(['up'], { RELAY_VPS_ENV: envFile, FAKE_REV: 'f'.repeat(40) })).toThrow(
        /git pull first/,
      );
      expect(() => run(['up'], { RELAY_VPS_ENV: envFile, FAKE_REV: '' })).toThrow(
        /carries no commit/,
      );
      // Images of two commits under one tag are refused, whatever pulled them.
      expect(() =>
        run(['up', '--tag', 'sha-abc123'], {
          RELAY_VPS_ENV: envFile,
          FAKE_REV: head,
          FAKE_REV_WORKER: 'e'.repeat(40),
        }),
      ).toThrow(/pull a tag of one commit/);
      expect(() =>
        run(['up', '--tag', 'sha-abc123'], {
          RELAY_VPS_ENV: envFile,
          FAKE_REV: '',
          FAKE_REV_WORKER: head,
        }),
      ).toThrow(/relay-trial-api:sha-abc123 carries no commit/);
    });

    it('REQ-486: --tag pulls the images of the commit it names, and refuses a tag Docker would not take', () => {
      pullingDocker();
      rmSync(join(dir, 'docker.log'), { force: true });
      const envFile = join(dir, 'tag.env');
      run(['up', '--tag', 'sha-abc123'], { RELAY_VPS_ENV: envFile, FAKE_REV: 'f'.repeat(40) });
      expect(calls()[0]).toBe(': pull ghcr.io/geopjinfo/relay-trial-api:sha-abc123');
      expect(calls().at(-1)).toMatch(/^ghcr\.io\/geopjinfo\/relay-trial:sha-abc123 compose /);
      expect(() => run(['up', '--tag', 'a;b'], { RELAY_VPS_ENV: envFile })).toThrow(
        /is not a Docker tag/,
      );
      expect(() => run(['up', '--fast'], { RELAY_VPS_ENV: envFile })).toThrow(/unknown option/);
      expect(() =>
        run(['up', '--tag', 'sha-abc123', '--build'], { RELAY_VPS_ENV: envFile }),
      ).toThrow(/don't go together/);
    });

    it('REQ-486: pulls the site image too once the env file asks for the landing page', () => {
      pullingDocker();
      const envFile = join(dir, 'pull-site.env');
      run(['status'], { RELAY_VPS_ENV: envFile });
      writeFileSync(
        envFile,
        readFileSync(envFile, 'utf8').replace(
          'RELAY_VPS_SITE_URL=',
          'RELAY_VPS_SITE_URL=https://relay.example.com',
        ),
      );
      rmSync(join(dir, 'docker.log'), { force: true });
      run(['up'], { RELAY_VPS_ENV: envFile, FAKE_REV: head });
      expect(calls().filter((c) => c.includes(' pull '))).toHaveLength(5);
      expect(calls()[4]).toBe(`: pull ghcr.io/geopjinfo/relay-trial-site:sha-${head}`);
      expect(calls().at(-1)).toContain('--profile demo --profile site up -d');
    });

    it('REQ-486: the image names follow RELAY_TRIAL_IMAGES and RELAY_TRIAL_TAG, and stay local without them', () => {
      const pulled = record(
        config([], ['demo', 'site'], {
          RELAY_TRIAL_IMAGES: 'ghcr.io/geopjinfo/relay-trial',
          RELAY_TRIAL_TAG: 'trial',
        })['services'],
      );
      for (const [name, app] of [
        ['api', 'api'],
        ['demo-secrets', 'api'],
        ['worker', 'worker'],
        ['migrate', 'worker'],
        ['chaos', 'chaos'],
        ['site', 'site'],
      ])
        expect(record(pulled[name ?? ''])['image'], name).toBe(
          `ghcr.io/geopjinfo/relay-trial-${app ?? ''}:trial`,
        );
    });
  });
});

describe('REQ-486: the trial-images workflow (D-1845)', () => {
  const workflow = read('.github/workflows/trial-images.yml');
  const script = read('deploy/hosted-trial/vps/deploy.sh');

  it('REQ-486: rebuilds on main for every path deploy.sh treats as part of the images', () => {
    const paths = [...workflow.matchAll(/^ {6}- "([^"]+)"$/gm)].map((m) =>
      (m[1] ?? '').replace(/\/\*\*$/, ''),
    );
    const listed = /IMAGE_PATHS=\(([^)]*)\)/.exec(script)?.[1] ?? '';
    const ours = listed
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p.replace(/^'|'$/g, ''));
    expect(paths.sort()).toEqual(ours.sort());
    expect(workflow).toMatch(/^ {4}branches: \[main\]$/m);
    expect(workflow).toMatch(/^ {2}workflow_dispatch:$/m);
  });

  it('REQ-486: pushes amd64 images by commit, pins every action, and moves trial only after all are pushed', () => {
    for (const m of workflow.matchAll(/uses: (\S+)/g)) expect(m[1], m[1]).toMatch(/@[0-9a-f]{40}$/);
    expect(workflow).toContain('platforms: linux/amd64');
    expect(workflow).toContain('tags: ${{ env.IMAGE }}:sha-${{ github.sha }}');
    // Prism-lite since the add-ons (REQ-653, D-1974).
    expect(workflow).toMatch(/app: \[api, worker, chaos, site, prism-lite\]/);
    expect(workflow).toMatch(/trial-tag:\n {4}needs: images/);
    // One run per ref at a time; only main moves trial, and the api, which deploy.sh reads, last.
    expect(workflow).toContain('group: trial-images-${{ github.ref }}\n  cancel-in-progress: true');
    expect(workflow).toMatch(/trial-tag:[\s\S]*if: github\.ref == 'refs\/heads\/main'/);
    expect(workflow).toContain('apps="${apps} api"');
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    // Only the GITHUB_TOKEN: no stored secret reaches this workflow.
    expect([...workflow.matchAll(/secrets\.(\w+)/g)].map((m) => m[1])).toEqual([
      'GITHUB_TOKEN',
      'GITHUB_TOKEN',
    ]);
  });
});
