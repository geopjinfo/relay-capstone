import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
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
// Ids come from the api as run_<uuid>; checked so they can go into SQL as literals.
export const lit = (id) => {
  if (!/^run_[0-9a-f-]+$/.test(id)) throw new Error(`unexpected run id ${id}`);
  return `'${id}'`;
};

// node:http with no agent, so each call gets its own socket: fetch's pooled keep-alive socket
// can be closed by the api while compose rescales, and a retried POST would start a second run.
export function api(method, path, body, headers = {}, base = API) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      `${base}${path}`,
      {
        method,
        agent: false,
        timeout: 10_000,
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
