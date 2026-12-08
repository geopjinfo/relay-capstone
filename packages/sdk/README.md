<!-- doc: vetted 2026-12-08 -->

# @relay/sdk

A typed TypeScript client for the Relay api, and a builder that writes workflow definitions in TypeScript. The client is generated from Relay's production OpenAPI document, so every path, parameter, request body and response is typed. The builder turns mistakes the compiler can see, such as an edge to a node that doesn't exist, into type errors. Everything else stays with the server.

ES modules only, Node.js 22 or later. Licensed under Apache-2.0.

## Install

The package isn't on a registry. Build the tarball from a Relay checkout and install the file:

```bash
pnpm sdk:pack /tmp/relay-sdk   # writes /tmp/relay-sdk/relay-sdk-<version>.tgz (default folder: dist/sdk)
cd my-project && pnpm add /tmp/relay-sdk/relay-sdk-*.tgz
```

`openapi-fetch` is its only dependency and installs with it.

## Quick start

Build a workflow, check it against the server, publish it and start a run. Set `RELAY_URL` and `RELAY_TOKEN` (the demo token or an API key):

```ts
import {
  approval,
  checkDefinition,
  condition,
  createRelayClient,
  defineWorkflow,
  manual,
  notify,
  ref,
} from '@relay/sdk';

const token = process.env['RELAY_TOKEN'];
if (token === undefined) throw new Error('set RELAY_TOKEN to the demo token or an API key');
const relay = createRelayClient({
  baseUrl: process.env['RELAY_URL'] ?? 'http://localhost:8080',
  token,
});

const amount = ref('trigger.body.amount_usd');
const expenses = defineWorkflow({
  id: 'wf_expenses',
  name: 'Expenses',
  trigger: manual(),
  entry: 'is_large',
  limits: { max_steps: 20 },
  nodes: {
    is_large: condition({ left: amount, op: 'greater_than', right: '100' }),
    finance_gate: approval({ message: `Expense of $${amount} needs finance` }),
    notice: notify({
      channel: 'email',
      to: ref('trigger.body.employee_email'),
      message: `Expense of $${amount} approved`,
    }),
  },
  edges: { is_large: { on_true: 'finance_gate', on_false: 'notice' }, finance_gate: 'notice' },
});

const check = await checkDefinition(relay, expenses);
if (!check.valid) throw new Error(check.errors.map((e) => e.message).join('\n'));

const created = await relay.POST('/workflows', { body: expenses });
if (created.error !== undefined) throw new Error(created.error.error.message);
const published = await relay.POST('/workflows/{workflowId}/publish', {
  params: { path: { workflowId: expenses.id } },
  body: null,
});
if (published.error !== undefined) throw new Error(published.error.error.message);
const { data, error } = await relay.POST('/workflows/{workflowId}/trigger', {
  params: { path: { workflowId: expenses.id } },
  body: { input: { amount_usd: 250, employee_email: 'sam@example.com' } },
});
if (error !== undefined) throw new Error(error.error.message);
console.log(`run ${data.run_id} started`);
```

`/workflows/validate` is served under the production profile only. This file is `examples/quickstart.ts` in the Relay repository and compiles against the packed tarball in its tests.

## The client

`createRelayClient({ baseUrl, token?, fetch?, headers? })` returns an `openapi-fetch` client typed by `paths`. Each call resolves to `{ data, error, response }`: an error status comes back as `error` and never throws. `RequestBody<'/workflows', 'post'>` and `ResponseBody<'/runs/{runId}', 'get', 200>` name any body.

## The definition builder

| Export | What it does |
|---|---|
| `defineWorkflow(spec)` | Takes the workflow's fields, `nodes` keyed by node id and `edges` keyed by the same ids, and returns the definition `POST /workflows` takes. Nodes keep the order they were written in. |
| `httpRequest`, `condition`, `delay`, `notify`, `ai`, `approval`, `orderAction` | One factory per pack node type, with the catalog's required params and enums typed. |
| `step(type, params?)` | Any other node type, such as an extension node, with untyped params. |
| `webhook({ secret })`, `schedule({ cron, timezone? })`, `manual()` | Triggers. |
| `ref(path)` | Writes `{{path}}`. Only `trigger.body...` and `nodes.<id>.output...` paths are accepted; any other path throws `DefinitionError` when `ref` is called. It is a path lookup, never an expression. |
| `checkDefinition(client, definition)` | Sends the definition to `POST /workflows/validate` and returns `valid`, `errors` and `warnings`. |

Edges: a `condition` node takes `{ on_true, on_false }`; any other node takes the next node's id, or `null` to end. Naming an id that isn't a node, leaving a branch out, or giving `on_true` to a node that isn't a `condition` fails to compile.

## Errors

- `DefinitionError` is thrown by `defineWorkflow` before anything is sent, for mistakes made from JavaScript or through a cast: an edge, edge key or `entry` naming an id that isn't a node, a missing branch, `on_true` on a node that isn't a condition, a node not made by a factory, params that aren't plain JSON values, an empty id, or an id that is a whole number (an object would reorder it).
- `RelayApiError` is thrown by `checkDefinition` on any status other than 200 and carries `status` and `body`, the api's error answer. The client's own calls never throw on a status.
- Publish validation (node types the server doesn't know, the approval-path warning, limits) runs on the server only, so `checkDefinition` is how you see it before publishing.
