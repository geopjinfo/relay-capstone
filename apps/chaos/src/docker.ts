import { request } from 'node:http';

/** A container the gate may kill, as Docker lists it. */
export interface Target {
  readonly id: string;
  readonly name: string;
}

/** The Docker Engine calls the gate makes, and nothing else. */
export interface DockerPort {
  /** Running containers that carry every one of these `key=value` labels. */
  listLabelled(labels: string | readonly string[]): Promise<Target[]>;
  kill(id: string): Promise<void>;
  /** Starts a container the gate killed itself; Docker treats a kill as a manual stop. */
  start(id: string): Promise<void>;
}

export class DockerError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'DockerError';
  }
}

interface ContainerSummary {
  readonly Id: string;
  readonly Names?: readonly string[];
  readonly Labels?: Readonly<Record<string, string>>;
}

function isSummary(v: unknown): v is ContainerSummary {
  return typeof v === 'object' && v !== null && typeof Reflect.get(v, 'Id') === 'string';
}

/**
 * Docker Engine API over its Unix socket. Container ids are checked as 64 hex characters before
 * they reach a path, so a crafted target can't name another endpoint.
 */
export function dockerOverSocket(socketPath: string, timeoutMs = 5_000): DockerPort {
  function call(method: 'GET' | 'POST', path: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method, timeout: timeoutMs }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body });
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new DockerError(`docker ${method} timed out`, 504)));
      req.on('error', reject);
      req.end();
    });
  }

  return {
    async listLabelled(labels) {
      const wanted = typeof labels === 'string' ? [labels] : [...labels];
      const pairs: (readonly [string, string])[] = [];
      for (const l of wanted) {
        const at = l.indexOf('=');
        // Docker reads a bare key as "has the label"; the gate only ever asks for exact values.
        if (at < 1) throw new DockerError(`not a key=value label: ${l}`, 400);
        pairs.push([l.slice(0, at), l.slice(at + 1)]);
      }
      if (pairs.length === 0) throw new DockerError('no label to list by', 400);
      const filters = encodeURIComponent(JSON.stringify({ label: wanted, status: ['running'] }));
      const res = await call('GET', `/containers/json?filters=${filters}`);
      if (res.status !== 200)
        throw new DockerError(`docker list answered ${String(res.status)}`, 502);
      const parsed: unknown = JSON.parse(res.body);
      if (!Array.isArray(parsed)) throw new DockerError('docker list was not an array', 502);
      // Docker applied the filter, but the gate checks every label again rather than trust it.
      return parsed
        .filter(isSummary)
        .filter((c) => pairs.every(([k, v]) => c.Labels?.[k] === v))
        .map((c) => ({ id: c.Id, name: (c.Names?.[0] ?? c.Id).replace(/^\//, '') }));
    },
    async kill(id) {
      if (!/^[0-9a-f]{64}$/.test(id)) throw new DockerError('not a container id', 400);
      const res = await call('POST', `/containers/${id}/kill?signal=SIGKILL`);
      // Gone or already stopped between the list and the kill: nothing was killed.
      if (res.status === 404 || res.status === 409)
        throw new DockerError(`docker kill answered ${String(res.status)}`, 404);
      if (res.status !== 204)
        throw new DockerError(`docker kill answered ${String(res.status)}`, 502);
    },
    async start(id) {
      if (!/^[0-9a-f]{64}$/.test(id)) throw new DockerError('not a container id', 400);
      const res = await call('POST', `/containers/${id}/start`);
      // 304: something else started it first, which is what we wanted anyway.
      if (res.status !== 204 && res.status !== 304)
        throw new DockerError(`docker start answered ${String(res.status)}`, 502);
    },
  };
}
