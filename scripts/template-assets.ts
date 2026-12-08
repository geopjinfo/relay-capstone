import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REDACTED, TemplateManifest } from '@relay/contract';
import {
  EXTENSION_CATALOG_FILE,
  loadExtensionCatalog,
  loadSeedWorkflows,
  type CodeRunner,
} from '@relay/engine';
import {
  DEFAULT_STEP_CEILING,
  type SimulateRequestOptions,
} from '../packages/sandbox/src/index.js';
import { format, resolveConfig } from 'prettier';

const templatesRoot = new URL('../templates/', import.meta.url);
const seedFile = new URL('../pack/data/seed_workflows.json', import.meta.url);

const ticket = {
  body: {
    message: 'Please refund my order',
    order_id: 'ord_2001',
    customer_email: 'buyer@example.test',
  },
};
const expense = {
  body: { amount_usd: 125, description: 'Train fare', employee_email: 'employee@example.test' },
};

const seedContent: ReadonlyMap<
  string,
  Pick<TemplateManifest, 'fields' | 'samples'> & { why: string }
> = new Map([
  [
    'wf_support_triage',
    {
      why: "The AI answer must match its schema, with one repair try, or the step fails. Even if a message talks the AI into a refund, the refund still waits for a person's approval. A worker restart doesn't refund twice: the refund carries the step's idempotency key, and the order service honours it.",
      fields: [
        { label: 'Webhook secret', pointer: '/trigger/secret' },
        { label: 'Support channel', pointer: '/nodes/5/params/to' },
      ],
      samples: [
        {
          name: 'Refund approved',
          fixtures: { trigger: ticket },
          expected_status: 'succeeded',
          sends: ['issue_refund', 'notify_customer'],
        },
        {
          name: 'Refund declined',
          fixtures: { trigger: ticket, approvals: { refund_gate: 'reject' } },
          expected_status: 'cancelled',
          sends: [],
        },
        {
          name: 'Order service refuses an unknown order',
          fixtures: { trigger: { body: { ...ticket.body, order_id: 'ord_9999' } } },
          expected_status: 'failed',
          sends: ['issue_refund'],
        },
      ],
    },
  ],
  [
    'wf_expense_approval',
    {
      why: "The approval wait survives worker restarts and deploys until the run's time limit, and the audit trail records who decided and when.",
      fields: [
        { label: 'Webhook secret', pointer: '/trigger/secret' },
        { label: 'Approval threshold', pointer: '/nodes/0/params/right' },
      ],
      samples: [
        {
          name: 'Finance approval',
          fixtures: { trigger: expense },
          expected_status: 'succeeded',
          sends: ['approved_notice'],
        },
        {
          name: 'Small expense',
          fixtures: { trigger: { body: { ...expense.body, amount_usd: 25 } } },
          expected_status: 'succeeded',
          sends: ['auto_ok'],
        },
      ],
    },
  ],
  [
    'wf_slow_fulfillment',
    {
      why: "Stop the worker during the wait and the run picks up where it left off. Each send carries its step's idempotency key, so a resume doesn't email or ship twice when the receiving service honours the key.",
      fields: [{ label: 'Packing delay', pointer: '/nodes/1/params/seconds' }],
      samples: [
        {
          name: 'Ship an order',
          fixtures: {
            trigger: { body: { order_id: 'ord_2001', customer_email: 'buyer@example.test' } },
          },
          expected_status: 'succeeded',
          sends: ['confirm', 'create_shipment', 'shipped_notice'],
        },
        {
          name: 'Shipping service refuses the shipment',
          fixtures: {
            trigger: { body: { order_id: 'ord_2001', customer_email: 'buyer@example.test' } },
            http: { create_shipment: { status: 422, body: { error: 'address_unverified' } } },
          },
          expected_status: 'failed',
          sends: ['confirm', 'create_shipment'],
        },
      ],
    },
  ],
  [
    'wf_runaway',
    {
      why: "Loops are allowed, and the step cap ends a runaway loop as failed with a reason that names the cap, so it can't run up calls forever.",
      fields: [{ label: 'Step cap', pointer: '/limits/max_steps' }],
      samples: [
        { name: 'Polling hits the step cap', fixtures: {}, expected_status: 'failed', sends: [] },
      ],
    },
  ],
]);

export function generateSeedManifests(): TemplateManifest[] {
  const raw: unknown = JSON.parse(readFileSync(seedFile, 'utf8'));
  const definitions = loadSeedWorkflows(raw);
  if (definitions.length !== seedContent.size) {
    throw new Error('Pack seed ids must match the template generator inputs');
  }

  return definitions.map((definition) => {
    const content = seedContent.get(definition.id);
    if (!content) throw new Error('Pack workflow is missing its template fields and samples');
    const trigger = {
      ...definition.trigger,
      ...(definition.trigger.secret === undefined ? {} : { secret: REDACTED }),
    };
    return TemplateManifest.parse({
      id: definition.id,
      definition: { ...definition, trigger },
      why: content.why,
      fields: content.fields,
      samples: content.samples,
    });
  });
}

/**
 * The publish options a template's `requires` turns on, so the simulator checks it as an install
 * with those flags would (REQ-469 part two, REQ-344).
 */
export function validationFor({ requires = [] }: TemplateManifest): {
  aiInputGuard?: boolean;
  secrets?: boolean;
  webhookDedupe?: boolean;
  schedules?: boolean;
  agentNode?: boolean;
} {
  return {
    ...(requires.includes('RELAY_AI_INPUT_GUARD') ? { aiInputGuard: true } : {}),
    ...(requires.includes('RELAY_SECRETS') ? { secrets: true } : {}),
    ...(requires.includes('RELAY_TRIGGER_IDEMPOTENCY') ? { webhookDedupe: true } : {}),
    ...(requires.includes('RELAY_SCHEDULES') ? { schedules: true } : {}),
    ...(requires.includes('RELAY_AGENT_NODE') ? { agentNode: true } : {}),
  };
}

// Templates hold no code steps, so a code step reaching this runner is a template bug.
const noCodeRunner: CodeRunner = {
  run: () => Promise.reject(new Error('templates have no code steps')),
};

/** Simulator options for a template's samples: its flags, and the extension catalog it needs. */
export function simulationFor(manifest: TemplateManifest): SimulateRequestOptions {
  const extension = manifest.requires?.includes('RELAY_EXT_CATALOG')
    ? loadExtensionCatalog(EXTENSION_CATALOG_FILE)
    : null;
  return {
    validation: validationFor(manifest),
    stepCeiling: DEFAULT_STEP_CEILING,
    ...(extension === null ? {} : { code: { extension, runner: noCodeRunner, runCreatedAtMs: 0 } }),
  };
}

export function readTemplates() {
  return readdirSync(templatesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name: directory }) => directory)
    .sort()
    .map((directory) => {
      const url = new URL(`${encodeURIComponent(directory)}/`, templatesRoot);
      const source = readFileSync(new URL('manifest.json', url), 'utf8');
      const raw: unknown = JSON.parse(source);
      const parsed = TemplateManifest.safeParse(raw);
      if (!parsed.success) {
        const fields = parsed.error.issues.map(({ path }) => path.join('.')).join(', ');
        throw new Error(`Invalid template manifest in ${directory} (${fields})`);
      }
      const manifest = parsed.data;
      if (manifest.id !== directory)
        throw new Error(`Template id must match directory ${directory}`);
      return { directory, manifest, source, url };
    });
}

export async function serializeManifest(manifest: TemplateManifest): Promise<string> {
  const filepath = fileURLToPath(new URL(`${manifest.id}/manifest.json`, templatesRoot));
  return format(JSON.stringify(manifest), { ...(await resolveConfig(filepath)), filepath });
}

function escapeXml(value: string): string {
  return value
    .replaceAll(/[^\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function renderThumbnail({ definition }: TemplateManifest): string {
  const { name, entry, nodes } = definition;
  const rowY = (index: number) => 68 + 38 * index;
  const rows = new Map(nodes.map(({ id }, index) => [id, rowY(index)]));
  const spans = nodes
    .flatMap((node, index) =>
      [node.next, node.on_true, node.on_false].flatMap((target) => {
        const start = rowY(index);
        const end = target == null ? undefined : rows.get(target);
        if (end === undefined) return [];
        return start === end ? [{ start: start - 6, end: end + 6 }] : [{ start, end }];
      }),
    )
    .sort((a, b) => Math.min(a.start, a.end) - Math.min(b.start, b.end));
  const laneEnds: number[] = [];
  const edges = spans.map(({ start, end }) => {
    const top = Math.min(start, end);
    const freeLane = laneEnds.findIndex((bottom) => bottom < top);
    const lane = freeLane === -1 ? laneEnds.length : freeLane;
    laneEnds[lane] = Math.max(start, end);
    const x = 280 + 10 * lane;
    return `<path d="M256 ${String(start)} H${String(x)} V${String(end)} H256"/>`;
  });
  const cards = nodes.map(({ id, type }, index) => {
    const y = rowY(index);
    const fill = id === entry ? '#c9ddfd' : '#e4ecf7';
    return `<rect x="24" y="${String(y - 14)}" width="230" height="28" rx="7" fill="${fill}"/><text x="34" y="${String(y + 4)}" font-size="12">${escapeXml(id.slice(0, 21))}</text><text x="244" y="${String(y + 4)}" font-size="10" text-anchor="end" fill="#43536a">${escapeXml(type.slice(0, 15))}</text>`;
  });
  const height = 78 + 38 * nodes.length;
  const width = 336 + 10 * Math.max(0, laneEnds.length - 4);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(width)} ${String(height)}" role="img">`,
    `<title>${escapeXml(name)}</title>`,
    '<rect width="100%" height="100%" rx="14" fill="#f4f8fe"/>',
    '<defs><marker id="arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="#587495"/></marker></defs>',
    `<g fill="none" stroke="#587495" marker-end="url(#arrow)">${edges.join('')}</g>`,
    '<g font-family="system-ui, sans-serif" fill="#14243b">',
    `<text x="24" y="34" font-size="16" font-weight="600">${escapeXml(name.slice(0, 32))}</text>`,
    ...cards,
    '</g>',
    '</svg>',
    '',
  ].join('\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  if (mode === 'seeds') {
    for (const manifest of generateSeedManifests()) {
      const url = new URL(`${manifest.id}/`, templatesRoot);
      mkdirSync(url, { recursive: true });
      writeFileSync(new URL('manifest.json', url), await serializeManifest(manifest));
      writeFileSync(new URL('thumbnail.svg', url), renderThumbnail(manifest));
    }
  } else if (mode === 'thumbnails') {
    for (const { url, manifest } of readTemplates()) {
      writeFileSync(new URL('thumbnail.svg', url), renderThumbnail(manifest));
    }
  } else {
    throw new Error('Choose seeds or thumbnails');
  }
}
