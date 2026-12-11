import { execFile, execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { promisify } from 'node:util';
import { collectResponse } from './scale-drill-plan.mjs';

const API = process.env.RELAY_API_URL ?? 'http://localhost:8080';

// Above `up --wait` on a cold start, so a wedged container fails the drill instead of hanging.
export const DOCKER_TIMEOUT_MS = 180_000;

export const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: DOCKER_TIMEOUT_MS,
  });
export const compose = (...args) => docker('compose', ...args);
// timeoutMs lets a polling caller keep one query from outliving its own deadline.
export const sql = (query, timeoutMs) =>
  execFileSync(
    'docker',
    ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'relay', '-d', 'relay', '-tAc', query],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs ?? DOCKER_TIMEOUT_MS,
    },
  ).trim();

const execFileAsync = promisify(execFile);
// Async twins for a drill that must stop on SIGINT/SIGTERM: the signal kills a call in flight.
export async function execAsync(file, args, { signal, timeoutMs = DOCKER_TIMEOUT_MS } = {}) {
  const pending = execFileAsync(file, args, { encoding: 'utf8', timeout: timeoutMs, signal });
  // Closed stdin, as with the sync helpers, so nothing the child runs waits on input.
  pending.child.stdin?.end();
  return (await pending).stdout;
}
export const dockerAsync = (args, options) => execAsync('docker', args, options);
export const composeAsync = (args, options) => dockerAsync(['compose', ...args], options);
export const sqlAsync = async (query, options) =>
  (
    await composeAsync(
      ['exec', '-T', 'postgres', 'psql', '-U', 'relay', '-d', 'relay', '-tAc', query],
      options,
    )
  ).trim();

// Ids come from the api as run_<uuid>; checked so they can go into SQL as literals.
export const lit = (id) => {
  if (!/^run_[0-9a-f-]+$/.test(id)) throw new Error(`unexpected run id ${id}`);
  return `'${id}'`;
};

// node:http with no agent, so each call gets its own socket: fetch's pooled keep-alive socket
// can be closed by the api while compose rescales, and a retried POST would start a second run.
export function api(method, path, body, headers = {}, base = API, { signal } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      `${base}${path}`,
      {
        method,
        agent: false,
        timeout: 10_000,
        signal,
        headers: {
          authorization: `Bearer ${process.env.RELAY_DEMO_TOKEN}`,
          'content-type': 'application/json',
          ...(payload === undefined ? {} : { 'content-length': Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        collectResponse(res).then(({ status, text }) => {
          if (status < 200 || status > 299)
            reject(new Error(`${method} ${path} -> ${status} ${text}`));
          else {
            try {
              resolve(JSON.parse(text));
            } catch (err) {
              reject(
                new Error(`${method} ${path} -> ${status} with a body that isn't JSON`, {
                  cause: err,
                }),
              );
            }
          }
        }, reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on('error', reject);
    req.end(payload);
  });
}
