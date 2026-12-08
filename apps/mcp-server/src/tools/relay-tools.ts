import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ID } from '../config.js';
import type { RelayToolsService, ToolOutcome } from '../services/relay-tools-service.js';

// REQ-131..135: four tools and no approval tool. Annotations are set honestly but are hints a
// client must not trust, so nothing relies on them (addons.md §4).
const Id = z.string().regex(ID, 'must match ^[A-Za-z0-9_-]{1,64}$');

interface ToolAnswer {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// An api refusal is a tool result the model can read, not a protocol error (REQ-131).
function answer<T>(outcome: ToolOutcome<T>): ToolAnswer {
  if (!outcome.ok) {
    const error = { code: outcome.code, message: outcome.message };
    return {
      content: [{ type: 'text', text: JSON.stringify({ error }) }],
      structuredContent: { error },
      isError: true,
    };
  }
  const value = { result: outcome.value };
  return {
    content: [{ type: 'text', text: JSON.stringify(outcome.value) }],
    structuredContent: value,
  };
}

export const TOOL_NAMES = ['list_workflows', 'start_run', 'get_run', 'cancel_run'] as const;

export function createRelayMcpServer(tools: RelayToolsService, version: string): McpServer {
  const server = new McpServer({ name: 'relay', version }, { capabilities: { tools: {} } });

  server.registerTool(
    'list_workflows',
    {
      title: 'List Relay workflows',
      description:
        'Lists the published Relay workflows this server may start: id, name and trigger type.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => answer(await tools.listWorkflows()),
  );

  server.registerTool(
    'start_run',
    {
      title: 'Start a Relay run',
      description:
        'Starts a run of a published workflow with the given input and returns its run_id. Not idempotent: calling it again, even after a lost answer, starts a second run. A run that reaches an approval gate waits for a person in the Relay console; no tool here can approve it.',
      inputSchema: z.object({
        workflow_id: Id,
        input: z.record(z.string(), z.unknown()).default({}),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ workflow_id, input }) => answer(await tools.startRun(workflow_id, input)),
  );

  server.registerTool(
    'get_run',
    {
      title: 'Read a Relay run',
      description:
        "Reads a run's status, error code and each step's node id, type and status. It never returns inputs, outputs or model text. A run waiting on approval comes with a console link for a person.",
      inputSchema: z.object({ run_id: Id }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ run_id }) => answer(await tools.getRun(run_id)),
  );

  server.registerTool(
    'cancel_run',
    {
      title: 'Cancel a Relay run',
      description: 'Cancels a run that has not ended. A run that already ended is refused.',
      inputSchema: z.object({ run_id: Id }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ run_id }) => answer(await tools.cancelRun(run_id)),
  );

  return server;
}
