import { createServer } from 'node:http';
import * as z from '@relay/contract/browser-zod';
import { createLogger } from '../../apps/trustdesk/src/logger.js';
import { createDeskReadHandler, readLatestReport } from './desk-bridge.js';

const Origin = z.string().check(
  z.refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === ''
    );
  }),
);
const Env = z.object({
  RELAY_API_URL: z._default(Origin, 'http://127.0.0.1:8080'),
  TRUSTDESK_URL: z._default(Origin, 'http://127.0.0.1:8095'),
  TRUSTDESK_DESK_PORT: z._default(z.coerce.number().check(z.int(), z.gte(1), z.lte(65535)), 8096),
  TRUSTDESK_DESK_READ_TOKEN: z.optional(z.string().check(z.regex(/^\S+$/))),
  TRUSTDESK_EVAL_REPORT: z.optional(z.string().check(z.minLength(1))),
});

const log = createLogger('info').child({ component: 'support-desk-bridge' });
const env = Env.safeParse(process.env);
if (!env.success) {
  log.error(
    { variables: env.error.issues.map(({ path }) => path[0]) },
    'invalid desk configuration',
  );
  process.exit(2);
}

const { TRUSTDESK_DESK_READ_TOKEN: token, TRUSTDESK_DESK_PORT: port } = env.data;
const handle = createDeskReadHandler({
  relayUrl: new URL(env.data.RELAY_API_URL),
  trustdeskUrl: new URL(env.data.TRUSTDESK_URL),
  ...(token === undefined ? {} : { credential: `Bearer ${token}` }),
  upstream: fetch,
  readReport: () => readLatestReport(env.data.TRUSTDESK_EVAL_REPORT),
  onUnavailable: () => {
    log.warn('support desk resource unavailable');
  },
});

const server = createServer((req, res) => {
  const { authorization, cookie } = req.headers;
  void handle(req.method, req.url, {
    ...(authorization === undefined ? {} : { authorization }),
    ...(cookie === undefined ? {} : { cookie }),
  }).then(({ status, body }) => {
    res.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(body));
  });
});

server.on('error', () => {
  log.error('support desk bridge could not listen');
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  log.info({ port }, 'support desk bridge listening');
});
