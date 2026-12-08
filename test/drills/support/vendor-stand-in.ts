import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

// Loopback stand-ins for the three vendors the REQ-592 drill sends to, so the drill and its
// counting run without sandbox accounts. Each copies the part of its vendor that matters here:
// Resend keeps a send's answer per Idempotency-Key for 24 h (its docs); Slack's chat.postMessage
// and GitHub's create-issue take no key, so every POST acts. They answer the same read paths the
// drill counts with on the real APIs. They prove the drill, never the vendors.
export interface VendorStandIn {
  /** `http://127.0.0.1:<port>`: Resend at /emails, Slack at /api/*, GitHub at /repos/*. */
  readonly origin: string;
  /** `127.0.0.1:<port>`, for the worker's SSRF allowlist. */
  readonly hostPort: string;
  /** Every POST that would act, repeats included, by vendor. */
  readonly posts: () => Readonly<Record<'resend' | 'slack' | 'github', number>>;
  close(): Promise<void>;
}

interface Email {
  readonly id: string;
  readonly subject: string;
  readonly created_at: string;
}
interface Message {
  readonly ts: string;
  readonly text: string;
  readonly channel: string;
}
interface Issue {
  readonly number: number;
  readonly title: string;
  state: 'open' | 'closed';
  updated_at: string;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;

export function startVendorStandIn(token: string): Promise<VendorStandIn> {
  const emails: Email[] = [];
  const byKey = new Map<string, Email>();
  const messages: Message[] = [];
  const issues: Issue[] = [];
  const posts = { resend: 0, slack: 0, github: 0 };
  let clock = 0;

  const handle = (req: IncomingMessage, res: ServerResponse, raw: string): void => {
    const url = new URL(req.url ?? '/', 'http://stand-in');
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(res, 401, { message: 'bad credentials' });
      return;
    }
    let body: unknown = null;
    try {
      body = raw === '' ? null : JSON.parse(raw);
    } catch {
      send(res, 400, { message: 'body is not JSON' });
      return;
    }
    const path = url.pathname;
    if (req.method === 'POST' && path === '/emails') {
      posts.resend += 1;
      const idem = req.headers['idempotency-key'];
      const seen = typeof idem === 'string' ? byKey.get(idem) : undefined;
      if (seen !== undefined) {
        send(res, 200, { id: seen.id });
        return;
      }
      const email = {
        id: `em_${String(emails.length + 1)}`,
        subject: String(field(body, 'subject')),
        created_at: new Date().toISOString(),
      };
      emails.push(email);
      if (typeof idem === 'string') byKey.set(idem, email);
      send(res, 200, { id: email.id });
      return;
    }
    if (req.method === 'GET' && path === '/emails') {
      send(res, 200, { object: 'list', has_more: false, data: [...emails].reverse() });
      return;
    }
    if (req.method === 'POST' && path === '/api/chat.postMessage') {
      posts.slack += 1;
      clock += 1;
      const message = {
        ts: `${String(Math.floor(Date.now() / 1000))}.${String(clock).padStart(6, '0')}`,
        text: String(field(body, 'text')),
        channel: String(field(body, 'channel')),
      };
      messages.push(message);
      send(res, 200, { ok: true, channel: message.channel, ts: message.ts });
      return;
    }
    if (req.method === 'GET' && path === '/api/conversations.history') {
      const channel = url.searchParams.get('channel');
      const oldest = Number(url.searchParams.get('oldest') ?? '0');
      const found = messages
        .filter((m) => m.channel === channel && Number(m.ts) > oldest)
        .reverse()
        .map((m) => ({ type: 'message', ts: m.ts, text: m.text }));
      send(res, 200, { ok: true, messages: found, has_more: false });
      return;
    }
    if (req.method === 'POST' && path === '/api/chat.delete') {
      const at = messages.findIndex((m) => m.ts === field(body, 'ts'));
      if (at >= 0) messages.splice(at, 1);
      send(res, 200, { ok: at >= 0 });
      return;
    }
    const repo = /^\/repos\/[^/]+\/[^/]+\/issues(?:\/(\d+))?$/.exec(path);
    if (repo !== null && req.headers['user-agent'] === undefined) {
      // GitHub refuses a request with no User-Agent; the drill's step must send one.
      send(res, 403, { message: 'User-Agent required' });
      return;
    }
    if (repo !== null && repo[1] === undefined && req.method === 'POST') {
      posts.github += 1;
      const issue: Issue = {
        number: issues.length + 1,
        title: String(field(body, 'title')),
        state: 'open',
        updated_at: new Date().toISOString(),
      };
      issues.push(issue);
      send(res, 201, issue);
      return;
    }
    if (repo !== null && repo[1] === undefined && req.method === 'GET') {
      // GitHub's `since` keeps issues updated at or after it.
      const since = Date.parse(url.searchParams.get('since') ?? '1970-01-01T00:00:00Z');
      send(
        res,
        200,
        [...issues].reverse().filter((i) => Date.parse(i.updated_at) >= since),
      );
      return;
    }
    if (repo !== null && repo[1] !== undefined && req.method === 'PATCH') {
      const issue = issues.find((i) => i.number === Number(repo[1]));
      if (issue === undefined) {
        send(res, 404, { message: 'Not Found' });
        return;
      }
      if (field(body, 'state') === 'closed') {
        issue.state = 'closed';
        issue.updated_at = new Date().toISOString();
      }
      send(res, 200, issue);
      return;
    }
    send(res, 404, { message: 'Not Found' });
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const hostPort = `127.0.0.1:${String(port)}`;
      resolve({
        origin: `http://${hostPort}`,
        hostPort,
        posts: () => ({ ...posts }),
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}
