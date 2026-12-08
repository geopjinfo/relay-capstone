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
