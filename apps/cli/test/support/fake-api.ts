import { runCli, type CliIo } from '../../src/cli.js';

export interface Call {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

/** A fake api: each handler answers one `METHOD /path`, in order of the calls it gets. */
export function fakeApi(routes: Record<string, (call: Call) => Response>) {
  const calls: Call[] = [];
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const call = {
      method: request.method,
      path: url.pathname + url.search,
      headers: request.headers,
      body: await request.text(),
    };
    calls.push(call);
    const handler = routes[`${call.method} ${url.pathname}`];
    return handler === undefined ? Response.json({}, { status: 599 }) : handler(call);
  };
  return { calls, fetch };
}

export const testConfig = (loginFile = '/nonexistent/relay.json') => ({
  url: 'http://relay.test',
  token: 'tok_cli',
  loginFile,
});

/** Runs the CLI against a fake api with a virtual clock; `io` overrides any field. */
export function run(
  argv: string[],
  fetch?: (r: Request) => Promise<Response>,
  io: Partial<CliIo> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = 0;
  const done = runCli(argv, {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    config: testConfig(),
    ...(fetch === undefined ? {} : { fetch }),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    ...io,
  });
  return done.then((code) => ({ code, out, err }));
}
