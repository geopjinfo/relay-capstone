import { Client, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { UpstreamError } from '@relay/engine';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import { transportError } from '../http/exchange.js';

/** Where an mcp connection points, and the Authorization value it sends (REQ-470). */
export interface McpServer {
  readonly url: string;
  /** The connection's whole `Authorization` value; absent for a server that takes none. */
  readonly authorization?: string | undefined;
}

export interface McpCallOptions {
  /** The whole exchange, negotiation included, ends by then (HTTP_TIMEOUT_MS). */
  readonly timeoutMs: number;
  /** Each HTTP answer stops being read past this, and the call fails (UPSTREAM_MAX_RESPONSE_BYTES). */
  readonly maxResponseBytes: number;
  /** Aborted on lease loss or shutdown. */
  readonly signal: AbortSignal;
  /** The SSRF-guarded agent in production; a MockAgent or plain agent in tests. */
  readonly dispatcher?: Dispatcher | undefined;
}

/** One tool a server lists: its name, what it says it does and its arguments' schema. */
export interface McpToolInfo {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

/** A tool's answer. `isError` is the tool's own failure, which the caller decides what to do with. */
export interface McpToolResult {
  readonly isError: boolean;
  readonly content: unknown;
  readonly structuredContent?: unknown;
}

const CLIENT_INFO = { name: 'relay', version: '2' };
/** The most tools a listing may hold; a server past it is refused, not cut. */
export const MCP_LIST_MAX = 1_000;
const MESSAGE_MAX = 200;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Printable and short: a server's error text is untrusted and could echo anything. */
function printable(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, MESSAGE_MAX);
}

interface Seen {
  status: number | null;
  tooLarge: boolean;
}

/** Rebuilds undici's answer as the fetch Response the SDK reads, counting bytes as it reads. */
function cappedResponse(
  res: Awaited<ReturnType<typeof undiciFetch>>,
  max: number,
  seen: Seen,
): Response {
  const headers = Object.fromEntries(res.headers.entries());
  const declared = Number(headers['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    seen.tooLarge = true;
    void res.body?.cancel();
    throw new Error('response past the size cap');
  }
  const source = res.body;
  const init = { status: res.status, statusText: res.statusText, headers };
  if (source === null) return new Response(null, init);
  const chunks = source[Symbol.asyncIterator]();
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done === true) {
        controller.close();
        return;
      }
      const chunk: unknown = next.value;
      if (!(chunk instanceof Uint8Array)) {
        controller.error(new TypeError('MCP answer chunk is not bytes'));
        return;
      }
      total += chunk.byteLength;
      if (total > max) {
        seen.tooLarge = true;
        await chunks.return?.();
        controller.error(new Error('response past the size cap'));
        return;
      }
      controller.enqueue(chunk);
    },
    async cancel() {
      await chunks.return?.();
    },
  });
  return new Response(body, init);
}

/**
 * Opens a client on the server for one operation and closes it after, so nothing is kept between
 * steps. Every request goes through undici on the given dispatcher with one deadline, redirects
 * fail, and each answer is read under the byte cap. Failures throw UpstreamError: a timeout, 429,
 * 5xx or lost connection is transient; a refused destination, other HTTP status, answer past the
 * cap or protocol error is permanent. Messages never carry what was sent or the credential.
 */
async function withClient<T>(
  server: McpServer,
  opts: McpCallOptions,
  use: (client: Client, request: { signal: AbortSignal; timeout: number }) => Promise<T>,
): Promise<T> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = AbortSignal.any([opts.signal, timeout]);
  const seen: Seen = { status: null, tooLarge: false };
  const fetchVia = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    // The SDK sends JSON-RPC as a string body; anything else is a bug here, not a request.
    const body = init?.body;
    if (body != null && typeof body !== 'string')
      throw new TypeError('MCP request body is not a string');
    const res = await undiciFetch(url, {
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      ...(body == null ? {} : { body }),
      // Seen, never followed: a redirect could carry the token to another host.
      redirect: 'manual',
      signal: init?.signal == null ? signal : AbortSignal.any([init.signal, signal]),
      ...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
    });
    seen.status = res.status;
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new Error(`MCP server redirected (HTTP ${String(res.status)})`);
    }
    return cappedResponse(res, opts.maxResponseBytes, seen);
  };
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: fetchVia,
    redirectPolicy: 'same-origin',
    requestInit: {
      redirect: 'error',
      headers: server.authorization === undefined ? {} : { Authorization: server.authorization },
    },
  });
  const client = new Client(CLIENT_INFO, { versionNegotiation: { mode: 'auto' } });
  try {
    await client.connect(transport, { signal, timeout: opts.timeoutMs });
    return await use(client, { signal, timeout: opts.timeoutMs });
  } catch (err) {
    throw mcpError(err, seen, timeout, opts.signal);
  } finally {
    await client.close().catch(() => undefined);
  }
}

function mcpError(
  err: unknown,
  seen: Seen,
  timeout: AbortSignal,
  signal: AbortSignal,
): UpstreamError {
  if (err instanceof UpstreamError) return err;
  if (seen.tooLarge)
    return new UpstreamError(
      'response_too_large',
      'permanent',
      'MCP server answer past the size cap',
      {
        cause: err,
      },
    );
  const status = seen.status;
  if (status !== null && (status < 200 || status >= 300)) {
    const transient = status === 429 || status >= 500;
    return new UpstreamError(
      'upstream_http',
      transient ? 'transient' : 'permanent',
      `MCP server answered HTTP ${String(status)}`,
      { status, cause: err },
    );
  }
  if (err instanceof ProtocolError)
    return new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      `MCP server error ${String(err.code)}: ${printable(err.message)}`,
      { cause: err },
    );
  return transportError(err, timeout, signal);
}

/** The server's tools, every page, as it lists them now. */
export function listMcpTools(server: McpServer, opts: McpCallOptions): Promise<McpToolInfo[]> {
  return withClient(server, opts, async (client, request) => {
    const listed = await client.listTools(undefined, request);
    if (listed.tools.length > MCP_LIST_MAX)
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        `MCP server lists more than ${String(MCP_LIST_MAX)} tools`,
      );
    return listed.tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: t.inputSchema,
    }));
  });
}

/**
 * Calls one tool. `meta` goes in the request's `_meta` (the step's key, so a server that dedupes
 * can). A result the tool marks `isError` comes back, not thrown.
 */
export function callMcpTool(
  server: McpServer,
  name: string,
  args: Readonly<Record<string, unknown>>,
  opts: McpCallOptions,
  meta: Readonly<Record<string, string>> = {},
): Promise<McpToolResult> {
  return withClient(server, opts, async (client, request) => {
    const result: unknown = await client.callTool(
      { name, arguments: { ...args }, _meta: { ...meta } },
      request,
    );
    if (!isRecord(result))
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'MCP tool answer is not an object',
      );
    return {
      isError: result['isError'] === true,
      content: result['content'] ?? null,
      ...(result['structuredContent'] === undefined
        ? {}
        : { structuredContent: result['structuredContent'] }),
    };
  });
}
