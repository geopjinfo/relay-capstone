import { compileOutputSchema } from '../schema/json-schema.js';
import { SECRET_NAME_PATTERN } from '../secrets/secret-ref.js';

/** The most tools one agent node may list (REQ-286). Each is a branch of every turn's schema. */
export const AGENT_MAX_TOOLS = 10;
/** The model turns an agent may take when `max_turns` is not set. */
export const AGENT_DEFAULT_TURNS = 5;
/** The highest `max_turns`; the run's step cap still bounds the whole run. */
export const AGENT_MAX_TURNS = 20;
/** A tool name, as the model writes it and the trace shows it. */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const DESCRIPTION_MAX = 1_000;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;
type Method = (typeof METHODS)[number];

export type ToolApproval = 'each_call' | 'none';

/** One tool the model may call: a fixed HTTP request whose arguments the model fills (D-1473). */
export interface HttpAgentTool {
  readonly kind: 'http';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly method: Method;
  /** Literal, never templated: the model picks arguments, never where they go. */
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** `each_call`: every call waits for its own approval at its own step_seq (D-1474). */
  readonly approval: ToolApproval;
}

// MCP's tool name rule, as the connection's allowlist holds it (REQ-470).
const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * A tool on an MCP server, through an `mcp` connection (REQ-470). Whether a call needs its own
 * approval is decided at run time from the pinned connection version's `read_only_tools`, never
 * from the definition or the server: `approval: each_call` can only add one.
 */
export interface McpAgentTool {
  readonly kind: 'mcp';
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly connection: string;
  /** The server's own name for the tool, which the connection's allowlist must hold. */
  readonly tool: string;
  /** The definition asked for an approval on every call, even of a read-only tool. */
  readonly alwaysApprove: boolean;
}

export type AgentTool = HttpAgentTool | McpAgentTool;

export interface AgentParams {
  readonly tools: readonly AgentTool[];
  readonly maxTurns: number;
}

export interface AgentParamProblem {
  /** Under the node's params: `tools.lookup.request.url`. */
  readonly path: string;
  readonly message: string;
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function isMethod(value: unknown): value is Method {
  return METHODS.some((m) => m === value);
}

function absoluteHttpUrl(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.username === '' &&
    url.password === '' &&
    !value.includes('{{')
  );
}

function readTool(
  name: string,
  raw: unknown,
  bad: (path: string, message: string) => void,
): AgentTool | null {
  const at = `tools.${name}`;
  if (!TOOL_NAME.test(name)) {
    bad(
      at,
      'a tool name is 1 to 64 lowercase letters, digits or underscores, starting with a letter',
    );
    return null;
  }
  if (!isObject(raw)) {
    bad(at, 'a tool is an object with description, input_schema and request');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (!['description', 'input_schema', 'request', 'mcp', 'approval'].includes(key))
      bad(`${at}.${key}`, `a tool has no "${key}"`);
  }
  const description = raw['description'];
  if (
    typeof description !== 'string' ||
    description.trim() === '' ||
    description.length > DESCRIPTION_MAX
  )
    bad(`${at}.description`, `description is 1 to ${String(DESCRIPTION_MAX)} characters`);
  const schema = raw['input_schema'];
  if (!isObject(schema) || schema['type'] !== 'object' || !isObject(schema['properties'])) {
    bad(`${at}.input_schema`, 'input_schema is a JSON Schema with type "object" and properties');
  } else if (schema['additionalProperties'] !== false) {
    // Closed, so the model can't add a parameter the publisher never listed.
    bad(`${at}.input_schema`, 'input_schema must set additionalProperties to false');
  } else {
    const compiled = compileOutputSchema(schema);
    if (!compiled.ok)
      bad(`${at}.input_schema`, `input_schema does not compile: ${compiled.reason}`);
  }
  const approval = raw['approval'];
  if (approval !== undefined && approval !== 'each_call' && approval !== 'none')
    bad(`${at}.approval`, 'approval is each_call or none');
  if (raw['mcp'] !== undefined) {
    if (raw['request'] !== undefined)
      bad(at, 'a tool is either an HTTP request or an MCP tool, not both');
    const mcp = readMcp(raw['mcp'], `${at}.mcp`, bad);
    if (mcp === null || !isObject(schema)) return null;
    return {
      kind: 'mcp',
      name,
      description: typeof description === 'string' ? description : '',
      inputSchema: schema,
      ...mcp,
      alwaysApprove: approval === 'each_call',
    };
  }
  const request = raw['request'];
  if (!isObject(request)) {
    bad(`${at}.request`, 'request is an object with method and url, or the tool names an mcp tool');
    return null;
  }
  for (const key of Object.keys(request)) {
    if (!['method', 'url', 'headers'].includes(key))
      bad(`${at}.request.${key}`, `request has no "${key}"`);
  }
  const method = request['method'];
  if (!isMethod(method)) bad(`${at}.request.method`, `method is one of ${METHODS.join(', ')}`);
  const url = request['url'];
  if (typeof url !== 'string' || !absoluteHttpUrl(url)) {
    bad(`${at}.request.url`, 'url is a literal absolute http or https URL, with no templates');
  } else if (method === 'GET' && isObject(schema) && isObject(schema['properties'])) {
    // An argument named like a fixed query key would repeat it, and many servers take the last.
    const fixed = new URL(url).searchParams;
    for (const name of Object.keys(schema['properties']))
      if (fixed.has(name))
        bad(
          `${at}.request.url`,
          `the url's query already sets "${name}", which is also an argument`,
        );
  }
  const headers: Record<string, string> = {};
  const rawHeaders = request['headers'];
  if (rawHeaders !== undefined) {
    if (!isObject(rawHeaders)) bad(`${at}.request.headers`, 'headers is a name to text map');
    else
      for (const [header, value] of Object.entries(rawHeaders)) {
        // A secret or connection reference is never sent from a tool in this part (D-1473).
        if (!HEADER_NAME.test(header) || typeof value !== 'string' || value.includes('{{'))
          bad(`${at}.request.headers.${header}`, 'a header is a plain name and literal text');
        else headers[header] = value;
      }
  }
  if (!isMethod(method) || typeof url !== 'string' || !isObject(schema)) return null;
  return {
    kind: 'http',
    name,
    description: typeof description === 'string' ? description : '',
    inputSchema: schema,
    method,
    url,
    headers,
    // A read needs no approval by default; anything that can change state does (D-1474).
    approval:
      approval === 'none' || approval === 'each_call'
        ? approval
        : method === 'GET'
          ? 'none'
          : 'each_call',
  };
}

function readMcp(
  raw: unknown,
  at: string,
  bad: (path: string, message: string) => void,
): { readonly connection: string; readonly tool: string } | null {
  if (!isObject(raw)) {
    bad(at, 'mcp is an object with connection and tool');
    return null;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'connection' && key !== 'tool') bad(`${at}.${key}`, `mcp has no "${key}"`);
  }
  const connection = raw['connection'];
  const tool = raw['tool'];
  // Literal, never templated: the model picks arguments, never which server or tool.
  if (typeof connection !== 'string' || !SECRET_NAME_PATTERN.test(connection))
    bad(`${at}.connection`, 'connection names an mcp connection');
  if (typeof tool !== 'string' || !MCP_TOOL_NAME.test(tool))
    bad(`${at}.tool`, "tool is the server's tool name: 1 to 128 letters, digits, _ - or .");
  return typeof connection === 'string' &&
    SECRET_NAME_PATTERN.test(connection) &&
    typeof tool === 'string' &&
    MCP_TOOL_NAME.test(tool)
    ? { connection, tool }
    : null;
}

/** The mcp connections an agent node's tools name, sorted and once each (REQ-470). */
export function agentMcpConnections(params: Readonly<Record<string, unknown>>): string[] {
  const tools = params['tools'];
  if (!isObject(tools)) return [];
  const names = new Set<string>();
  for (const raw of Object.values(tools)) {
    if (!isObject(raw) || !isObject(raw['mcp'])) continue;
    const connection = raw['mcp']['connection'];
    if (typeof connection === 'string' && SECRET_NAME_PATTERN.test(connection))
      names.add(connection);
  }
  return [...names].sort();
}

/**
 * Reads an agent node's `tools` and `max_turns` the way publish reports them. The planner and the
 * executors read the same snapshot, so they call this on params that already passed.
 */
export function readAgentParams(params: Readonly<Record<string, unknown>>): {
  readonly problems: readonly AgentParamProblem[];
  readonly agent: AgentParams | null;
} {
  const problems: AgentParamProblem[] = [];
  const bad = (path: string, message: string): void => {
    problems.push({ path, message });
  };
  const rawTools = params['tools'];
  const tools: AgentTool[] = [];
  if (!isObject(rawTools)) {
    bad('tools', 'tools is a map of tool name to tool');
  } else {
    const names = Object.keys(rawTools);
    if (names.length === 0 || names.length > AGENT_MAX_TOOLS)
      bad('tools', `an agent lists 1 to ${String(AGENT_MAX_TOOLS)} tools`);
    for (const name of names) {
      const tool = readTool(name, rawTools[name], bad);
      if (tool !== null) tools.push(tool);
    }
  }
  const turns = params['max_turns'];
  if (
    turns !== undefined &&
    (typeof turns !== 'number' || !Number.isInteger(turns) || turns < 1 || turns > AGENT_MAX_TURNS)
  )
    bad('max_turns', `max_turns is a whole number from 1 to ${String(AGENT_MAX_TURNS)}`);
  return {
    problems,
    agent:
      problems.length > 0
        ? null
        : { tools, maxTurns: typeof turns === 'number' ? turns : AGENT_DEFAULT_TURNS },
  };
}
