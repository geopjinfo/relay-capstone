import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Worker,
} from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, TriggerResponse } from '@relay/contract';
import { AUTH, TOKEN, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession, memberSession } from './support/console-session.js';
import { fakeAiGateway, type FakeAiGateway } from './support/fake-ai-gateway.js';

const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const consoleRequire = createRequire(new URL('../../apps/console/package.json', import.meta.url));
const axeSource = readFileSync(consoleRequire.resolve('axe-core/axe.min.js'), 'utf8');
const wcagTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
const themes = ['light', 'dark'] as const;
const desktop = { width: 1280, height: 1024 };
const narrow = { width: 320, height: 640 };

const workflow = 'wf_expense_approval';
const approval = 'apr_browser_a11y';
const schedule = 'browser-a11y-schedule';
const scheduleName = 'Browser accessibility schedule';
const httpWorkflow = 'wf_browser_a11y_http';
const importedIntegration = 'Shop';
const template = 'invoice_approval';
let harness: ApiHarness | undefined;
let gateway: FakeAiGateway | undefined;
let browser: Browser | undefined;
let zoomBrowser: BrowserContext | undefined;
let extension: string | undefined;
let extensionId: string | undefined;
let origin = '';
let session = '';
let orgAdmin = '';
let runId = '';
let httpRunId = '';

interface Screen {
  path: string;
  heading: string | RegExp;
  ready?: string | ((page: Page) => Locator);
  reveal?: { trigger: string; content: string }[];
  // 'token' is the token prompt; 'pasted-token' is a token tab after Continue (no session).
  // 'org-admin' is a session that may manage the organization, not just the workspace.
  auth?: 'sign-in' | 'token' | 'pasted-token' | 'org-admin';
}

const screens: Screen[] = [
  {
    path: '/',
    heading: 'Overview',
    ready: 'figure ol',
    reveal: [{ trigger: 'figure summary', content: 'figure table' }],
  },
  { path: '/workflows', heading: 'Workflows', ready: 'tbody a' },
  {
    path: `/workflows/${workflow}`,
    heading: /expense/i,
    ready: 'section[aria-labelledby=workflow-versions-title] tbody',
  },
  {
    path: `/workflows/${workflow}/builder`,
    heading: /^Builder:/,
    // Below md the canvas starts hidden behind "Show the canvas", so the Steps list is the page.
    ready: (page) =>
      page.locator(
        (page.viewportSize()?.width ?? desktop.width) >= 768
          ? '.react-flow__node'
          : '[data-step-row]',
      ),
  },
  { path: '/runs', heading: 'Runs', ready: 'tbody a' },
  {
    path: '/runs/:run?step=1',
    heading: /^Run /,
    ready: '#step-title',
    // Trigger input is open in its own panel (D-2352), so only the disclosures need opening.
    reveal: [
      {
        trigger: 'summary:text-is("Definition snapshot")',
        content: 'pre[aria-label="Definition snapshot"]',
      },
    ],
  },
  {
    path: `/approvals?approval=${approval}`,
    heading: 'Approvals',
    ready: '#approval-detail-title',
  },
  { path: `/approve/${approval}`, heading: `Approval ${approval}`, ready: 'main figure' },
  {
    path: '/settings/audit',
    heading: 'Audit log',
    ready: '[data-event-link]',
    reveal: [{ trigger: '[data-event-link]', content: '#audit-event-title' }],
  },
  { path: '/settings/appearance', heading: 'Appearance', ready: 'select' },
  { path: '/settings/admin', heading: 'Admin', ready: 'main dl' },
  { path: '/settings/admin/members', heading: 'Members and roles', ready: 'tbody tr' },
  { path: '/settings/admin/api-keys', heading: 'API keys', ready: 'main form' },
  { path: '/settings/admin/secrets', heading: 'Secrets', ready: 'main form' },
  {
    path: '/settings/admin/inbound-webhooks',
    heading: 'Inbound webhooks',
    ready: (page) => page.getByRole('region', { name: 'Inbound table' }),
  },
  { path: '/settings/admin/outbound-webhooks', heading: 'Outbound webhooks', ready: 'main form' },
  {
    path: '/settings/admin/schedules',
    heading: 'Schedules',
    ready: (page) => page.getByRole('heading', { level: 2, name: scheduleName }),
  },
  { path: '/settings/admin/data', heading: 'Data and retention', ready: '#retention-title' },
  { path: '/settings/admin/limits', heading: 'Runtime limits', ready: '#boot-limits-title' },
  { path: '/settings/admin/system', heading: 'System', ready: 'main dl' },
  { path: '/settings/admin/features', heading: 'Features', ready: 'main article h2' },
  // Signed-in pages that were not in the first pass (REQ-256, issue #297).
  { path: '/templates', heading: 'Templates', ready: 'main article' },
  { path: '/integrations', heading: 'Integrations', ready: '#integrations-catalog' },
  {
    path: `/integrations/${importedIntegration}/changes`,
    heading: `What changed in ${importedIntegration}`,
    ready: 'main select',
  },
  { path: '/new', heading: 'New workflow', ready: 'main a' },
  // Pages that read flags, ledger rows or an org role seeded above (REQ-256, issue #1226).
  { path: `/templates/${template}/use`, heading: /^Use /, ready: 'main form fieldset' },
  { path: '/describe', heading: 'Start from plain English', ready: 'main textarea' },
  { path: '/ai/usage', heading: 'AI usage', ready: 'main dl, main table' },
  { path: '/ai/requests', heading: 'AI requests', ready: 'main tbody tr' },
  {
    path: '/getting-started/sample-run',
    heading: 'Sample run',
    ready: 'ol[aria-label="Steps so far"] li',
  },
  {
    path: '/settings/admin/org-members',
    heading: 'Organization members',
    auth: 'org-admin',
    ready: 'main tbody tr',
  },
  { path: '/ai/evals', heading: 'AI evals', ready: 'main section' },
  { path: '/ai/addons', heading: 'AI add-ons', ready: 'main section' },
  { path: '/settings/account', heading: 'Account', ready: 'main form, main dl' },
  { path: `/workflows/${workflow}/tests`, heading: 'Tests', ready: 'main section' },
  // /billing redirects to Plan and billing (REQ-771).
  { path: '/billing', heading: 'Plan and billing', ready: 'main section' },
  { path: '/settings/admin/projects', heading: 'Projects', ready: 'main section' },
  { path: '/settings/admin/organization', heading: 'Organization', ready: 'main section' },
  { path: '/settings/admin/security', heading: 'Security', ready: 'main section' },
  { path: '/settings/admin/ai', heading: 'AI providers and budgets', ready: 'main section' },
  { path: '/settings/admin/usage', heading: 'Usage and limits', ready: 'main section' },
  { path: '/settings/admin/billing', heading: 'Plan and billing', ready: '#billing-plan, main p' },
  {
    path: '/settings/admin/workspaces',
    heading: 'Workspaces',
    ready: '[aria-label="Workspaces in this organization"]',
  },
  { path: '/settings/admin/access', heading: 'Sign-in and access', ready: 'main section' },
  { path: '/settings/admin/sso', heading: 'Single sign-on', ready: 'main section' },
  { path: '/settings/admin/support-access', heading: 'Support access', ready: 'main p' },
  { path: '/settings/admin/org-audit', heading: 'Org audit', ready: 'main p' },
  // /operator/orgs is multi-tenant only behind RELAY_OPERATOR_USER_IDS.
  // The HTTP step with retries: the run's step panel and the builder's settings form.
  {
    path: '/runs/:httpRun?step=1',
    heading: /^Run /,
    ready: 'section[aria-labelledby=retries-1] ol',
  },
  {
    path: `/workflows/${httpWorkflow}/builder`,
    heading: /^Builder:/,
    ready: '[data-step-row]',
    reveal: [{ trigger: '[data-step-row]', content: 'h3:text-matches("^Settings")' }],
  },
  // Token tab (issue #297): v1's pages, after a token is pasted and accepted.
  { path: '/', heading: 'Workflows', auth: 'pasted-token', ready: 'tbody a' },
  { path: `/workflows/${workflow}`, heading: /expense/i, auth: 'pasted-token', ready: 'main h2' },
  { path: '/runs', heading: 'Runs', auth: 'pasted-token', ready: 'tbody a' },
  { path: '/runs/:run', heading: /^Run /, auth: 'pasted-token', ready: 'main table, main ol' },
  { path: '/approvals', heading: 'Approvals', auth: 'pasted-token', ready: 'main table, main ul' },
  { path: '/settings/audit', heading: 'Audit log', auth: 'pasted-token' },
  { path: '/getting-started/sample-run', heading: 'Page not found', auth: 'pasted-token' },
  { path: '/sign-in', heading: 'Sign in to Relay', auth: 'sign-in', ready: 'form' },
  { path: '/', heading: 'Relay console', auth: 'token', ready: 'form' },
  { path: '/page-that-does-not-exist', heading: 'Page not found' },
];

const orderSchema = {
  type: 'object',
  required: ['id', 'status'],
  properties: {
    id: { type: 'string' },
    status: { type: 'string', enum: ['open', 'paid'] },
  },
} as const;
const jsonResponse = (schema: unknown) => ({ 'application/json': { schema } });

function shopSpec(order: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    openapi: '3.1.0',
    info: { title: importedIntegration, version: '1' },
    paths: {
      '/orders/{id}': {
        get: {
          operationId: 'getOrder',
          summary: 'Get an order',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'ok',
              content: jsonResponse({ $ref: '#/components/schemas/Order' }),
            },
          },
        },
      },
      '/ping': { get: { operationId: 'ping', responses: { '204': { description: 'up' } } } },
      ...extra,
    },
    components: { schemas: { Order: order } },
  });
}

async function importSpec(h: ApiHarness, spec: string): Promise<void> {
  const res = await h.app.inject({
    method: 'PUT',
    url: `/integrations/${importedIntegration}`,
    headers: { ...AUTH, 'content-type': 'application/json' },
    payload: JSON.stringify({ spec }),
  });
  expect(res.statusCode, res.body).toBe(201);
}

async function seed(h: ApiHarness): Promise<void> {
  await h.seed();
  await importSpec(
    h,
    shopSpec(orderSchema, {
      '/refunds': {
        post: {
          operationId: 'refund',
          requestBody: { required: true, content: jsonResponse({ type: 'object' }) },
          responses: { '200': { description: 'ok' } },
        },
      },
    }),
  );
  await importSpec(
    h,
    shopSpec({
      ...orderSchema,
      properties: {
        ...orderSchema.properties,
        status: { type: 'string', enum: ['open', 'paid', 'void'] },
      },
    }),
  );
  const scheduled = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: AUTH,
    payload: {
      id: schedule,
      name: scheduleName,
      trigger: { type: 'schedule', cron: '0 1 * * *', timezone: 'Europe/Paris' },
      entry: 'done',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'done',
          type: 'notify',
          params: { channel: 'chat', to: '#ops', message: 'Done' },
          next: null,
        },
      ],
    },
  });
  expect(scheduled.statusCode, scheduled.body).toBe(201);
  const published = await h.app.inject({
    method: 'POST',
    url: `/workflows/${schedule}/publish`,
    headers: AUTH,
  });
  expect(published.statusCode, published.body).toBe(200);

  const http = await h.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: AUTH,
    payload: {
      id: httpWorkflow,
      name: 'Browser accessibility HTTP call',
      trigger: { type: 'manual' },
      entry: 'fetch',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'fetch',
          type: 'http_request',
          params: { method: 'GET', url: 'https://example.com/status' },
          next: null,
        },
      ],
    },
  });
  expect(http.statusCode, http.body).toBe(201);
  const httpPublished = await h.app.inject({
    method: 'POST',
    url: `/workflows/${httpWorkflow}/publish`,
    headers: AUTH,
  });
  expect(httpPublished.statusCode, httpPublished.body).toBe(200);
  const httpTriggered = await h.app.inject({
    method: 'POST',
    url: `/workflows/${httpWorkflow}/trigger`,
    headers: AUTH,
    payload: { input: {} },
  });
  expect(httpTriggered.statusCode, httpTriggered.body).toBe(202);
  httpRunId = TriggerResponse.parse(httpTriggered.json()).run_id;
  // A run whose HTTP step used its third attempt on a 503: the step panel explains the retries.
  await h.db.transaction().execute(async (db) => {
    await db
      .updateTable('runs')
      .set({
        status: 'failed',
        current_node_id: 'fetch',
        started_at: new Date(),
        finished_at: new Date(),
        steps_executed: 1,
      })
      .where('id', '=', httpRunId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('steps')
      .values({
        run_id: httpRunId,
        node_id: 'fetch',
        node_type: 'http_request',
        step_seq: 1,
        status: 'failed',
        attempt: 3,
        resolved_input: JSON.stringify({ method: 'GET', url: 'https://example.com/status' }),
        error: JSON.stringify({
          code: 'upstream_http',
          message: 'The upstream answered 503.',
          status: 503,
        }),
        finished_at: new Date(),
        duration_ms: 120,
      })
      .executeTakeFirstOrThrow();
  });

  const response = await h.app.inject({
    method: 'POST',
    url: `/workflows/${workflow}/trigger`,
    headers: AUTH,
    payload: {
      input: {
        description: 'Conference registration',
        amount_usd: 250,
        reference: 'registration-'.repeat(16),
      },
    },
  });
  expect(response.statusCode, response.body).toBe(202);
  runId = TriggerResponse.parse(response.json()).run_id;
  // Put the fixture at its approval gate without starting a worker or sending a notification.
  await h.db.transaction().execute(async (db) => {
    await db
      .updateTable('runs')
      .set({
        status: 'waiting_approval',
        current_node_id: 'finance_gate',
        started_at: new Date(),
        steps_executed: 1,
      })
      .where('id', '=', runId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('steps')
      .values({
        run_id: runId,
        node_id: 'finance_gate',
        node_type: 'approval',
        step_seq: 1,
        status: 'waiting',
      })
      .executeTakeFirstOrThrow();
    await db
      .insertInto('approvals')
      .values({
        id: approval,
        run_id: runId,
        node_id: 'finance_gate',
        step_seq: 1,
        message: 'Conference registration needs approval.',
      })
      .executeTakeFirstOrThrow();
  });
  // One AI step's calls on the cost ledger, so AI usage shows spend rather than its empty state.
  await h.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source)
     VALUES ('ws_default', $1, $2, 1, 1, 1, 'finance_gate', 'gpt-x', 'gpt-x', 420, 64, '1830',
       'provider')`,
    [workflow, runId],
  );
}

beforeAll(async () => {
  gateway = await fakeAiGateway([
    {
      id: 'req_browser_a11y',
      created_at: new Date().toISOString(),
      key_id: 'vk_relay',
      route: 'triage',
      connection: 'primary',
      model: 'gpt-x',
      status: 200,
      error_code: null,
      prompt_tokens: 420,
      completion_tokens: 64,
      cost_micros: '1830',
      fallback: false,
      cache_hit: false,
      latency_ms: 812,
      trace_id: 'tr-browser-a11y',
      otel_trace_id: null,
      run_id: null,
      step_seq: null,
      cache: 'miss',
      route_reason: null,
      attempts: 1,
      charged_micros: '1830',
      charge_status: 'settled',
      replayed: false,
    },
  ]);
  harness = await startApi({
    consoleDir: CONSOLE_DIR,
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_API_KEYS: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: randomBytes(32).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_SCHEDULES: 'true',
      RELAY_RETENTION: 'true',
      RELAY_TEMPLATES: 'true',
      RELAY_OPENAPI_IMPORT: 'true',
      RELAY_WORKSPACE_PROJECTS: 'true',
      RELAY_COST_LEDGER: 'true',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: gateway.url,
      AI_GATEWAY_ADMIN_TOKEN: `browser-a11y-${'x'.repeat(32)}`,
      // /describe only needs the compiler on; nothing here submits a description to a model.
      NL_COMPILER_ENABLED: 'true',
      AI_MODEL: 'browser-a11y-model',
      AI_API_KEY: 'browser-a11y-unused',
    },
  });
  await seed(harness);
  session = await adminSession(harness, 'accessibility@example.com');
  orgAdmin = await memberSession(
    harness,
    'accessibility-org@example.com',
    'admin',
    'Browser test org admin',
    'admin',
  );
  const bound = await harness.app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://localhost:${new URL(bound).port}`;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  try {
    await Promise.all([browser?.close(), zoomBrowser?.close()]);
  } finally {
    try {
      if (extension !== undefined) await rm(extension, { recursive: true, force: true });
    } finally {
      await Promise.all([harness?.close(), gateway?.close()]);
    }
  }
});

async function open(page: Page, screen: Screen, theme: (typeof themes)[number]): Promise<void> {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.context().clearCookies();
  if (screen.auth === 'token') {
    await page.route('**/auth/methods', (route) => route.fulfill({ status: 404 }));
  } else if (screen.auth === 'pasted-token') {
    await page.route('**/auth/methods', (route) => route.fulfill({ status: 404 }));
  } else if (screen.auth === undefined || screen.auth === 'org-admin') {
    await page.context().addCookies([
      {
        name: SESSION_COOKIE,
        value: screen.auth === 'org-admin' ? orgAdmin : session,
        url: origin.replace('http:', 'https:'),
        secure: true,
        httpOnly: true,
      },
    ]);
  }
  const path = screen.path.replace(':httpRun', httpRunId).replace(':run', runId);
  if (screen.auth === 'pasted-token') {
    await page.goto(`${origin}/console/#/`);
    await page.getByLabel(/token/i).fill(TOKEN);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('heading', { level: 1, name: 'Workflows' }).waitFor();
    // The token lives in memory, so moving on by hash keeps it.
    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, `#${path}`);
  } else {
    await page.goto(`${origin}/console/#${path}`);
  }
  await page.getByRole('heading', { level: 1, name: screen.heading }).waitFor();
  if (screen.ready !== undefined) {
    const ready =
      typeof screen.ready === 'string' ? page.locator(screen.ready) : screen.ready(page);
    await ready.first().waitFor();
  }
  for (const { trigger, content } of screen.reveal ?? []) {
    await page.locator(trigger).first().click();
    await page.locator(content).first().waitFor();
  }
  await page
    .getByText(/^Loading(?: .+)?\.\.\.$/)
    .first()
    .waitFor({ state: 'hidden' });
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  expect(await page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme)).toBe(theme);
  await page.evaluate(() => document.fonts.ready);
}

async function axeViolations(page: Page): Promise<string[]> {
  // Evaluating through Playwright keeps the console's real CSP in place.
  await page.evaluate(axeSource);
  return page.evaluate(async (tags) => {
    const { axe } = window;
    if (axe === undefined) throw new Error('axe did not load');
    const result = await axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return result.violations.flatMap(({ id, nodes }) =>
      nodes.map(({ target }) => `${id}: ${target.join(' ')}`),
    );
  }, wcagTags);
}

async function reflowProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const problems: string[] = [];
    const width = document.documentElement.clientWidth;
    for (const region of document.querySelectorAll(
      'html, body, main, nav, pre, [role="menu"], [role="dialog"], [role="alertdialog"]',
    )) {
      if (region.checkVisibility() && region.scrollWidth > region.clientWidth)
        problems.push(
          `${region.tagName}#${region.id}: ${String(region.scrollWidth)} > ${String(region.clientWidth)}`,
        );
    }
    // Checked whether or not the table overflows here, since a longer row can make it scroll.
    for (const table of document.querySelectorAll<HTMLElement>('.table-scroll')) {
      if (!table.checkVisibility()) continue;
      if (
        table.tabIndex < 0 ||
        table.getAttribute('role') !== 'region' ||
        !table.getAttribute('aria-label')?.trim()
      ) {
        problems.push('A table scroll region has no name, region role or keyboard focus');
      }
    }
    for (const table of document.querySelectorAll('table')) {
      if (!table.checkVisibility()) continue;
      if (table.closest('.table-scroll') !== null) continue;
      // Clipped to 1px for screen readers only, so there is nothing on screen to reflow.
      if (table.closest('.visually-hidden') !== null) continue;
      if (
        table.scrollWidth > table.clientWidth ||
        table.getBoundingClientRect().right > width + 1
      ) {
        problems.push(
          `A table outside a scroll region overflows: ${table.getAttribute('aria-label') ?? ''}`,
        );
      }
    }
    for (const element of document.querySelectorAll(
      'a[href], button, input, select, textarea, summary, [tabindex="0"], .graph-canvas',
    )) {
      // Tables and graph nodes have their own viewport. The canvas toolbar still has to fit.
      if (element.parentElement?.closest('.table-scroll, .react-flow__viewport') != null) continue;
      if (!element.checkVisibility({ visibilityProperty: true })) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      const label = element.getAttribute('aria-label') ?? element.textContent.trim();
      if (box.left < -1 || box.right > width + 1) {
        problems.push(`${element.tagName}: ${label} extends past the viewport`);
      }
      for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowX === 'visible') continue;
        const boundary = parent.getBoundingClientRect();
        if (box.left < boundary.left - 1 || box.right > boundary.right + 1) {
          problems.push(`${element.tagName}: ${label} is clipped by ${parent.tagName}`);
          break;
        }
      }
    }
    return problems;
  });
}

async function zoomContext(): Promise<BrowserContext> {
  if (zoomBrowser !== undefined) return zoomBrowser;
  extension = await mkdtemp(join(tmpdir(), 'relay-browser-zoom-'));
  await writeFile(
    join(extension, 'manifest.json'),
    JSON.stringify({
      manifest_version: 3,
      name: 'Relay browser zoom test',
      version: '1.0',
      permissions: ['tabs'],
      background: { service_worker: 'zoom.js' },
    }),
  );
  await writeFile(
    join(extension, 'zoom.js'),
    "chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => { if (message?.type === 'ping') sendResponse({ ok: true }); });",
  );
  await writeFile(
    join(extension, 'ping.html'),
    '<!doctype html><title>Relay browser zoom test</title><script src="ping.js"></script>',
  );
  await writeFile(
    join(extension, 'ping.js'),
    "chrome.runtime.sendMessage({ type: 'ping' }, () => { document.documentElement.dataset.ping = chrome.runtime.lastError ? 'error' : 'ok'; });",
  );
  zoomBrowser = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    viewport: null,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  return zoomBrowser;
}

function extensionIdFromWorker(worker: Worker): string {
  const parsed = new URL(worker.url());
  if (parsed.protocol !== 'chrome-extension:' || parsed.hostname.length === 0) {
    throw new Error(`Unexpected zoom extension worker URL: ${worker.url()}`);
  }
  return parsed.hostname;
}

function isStoppedWorkerError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes('Target page, context or browser has been closed') ||
      error.message.includes('Target closed') ||
      error.message.includes('Worker was closed') ||
      error.message.includes('Execution context was destroyed') ||
      error.message.includes('Service worker restarted'))
  );
}

async function liveZoomWorker(context: BrowserContext): Promise<Worker | undefined> {
  for (const worker of context.serviceWorkers()) {
    try {
      const id = extensionIdFromWorker(worker);
      await worker.evaluate(() => true);
      extensionId = id;
      return worker;
    } catch (error: unknown) {
      if (!isStoppedWorkerError(error)) throw error;
      // A stopped MV3 worker can remain in Playwright's list until Chromium reports it gone.
    }
  }
  return undefined;
}

async function zoomWorker(context: BrowserContext): Promise<Worker> {
  const live = await liveZoomWorker(context);
  if (live !== undefined) return live;

  if (extensionId === undefined) {
    const worker = await context.waitForEvent('serviceworker', { timeout: 10_000 });
    extensionId = extensionIdFromWorker(worker);
    return worker;
  }

  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extensionId}/ping.html`);
    await page.waitForFunction(() => document.documentElement.dataset.ping === 'ok');
    await expect.poll(async () => (await liveZoomWorker(context)) !== undefined).toBe(true);
    const worker = await liveZoomWorker(context);
    if (worker === undefined) throw new Error('Zoom extension service worker did not wake');
    return worker;
  } finally {
    await page.close();
  }
}

interface ZoomTabs {
  query(query: Record<string, never>): Promise<{ id?: number; url?: string }[]>;
  setZoomSettings(id: number, settings: { mode: 'automatic'; scope: 'per-tab' }): Promise<void>;
  setZoom(id: number, factor: number): Promise<void>;
  getZoom(id: number): Promise<number>;
}

declare global {
  var chrome: { tabs: ZoomTabs };
}

async function sizeDesktop(context: BrowserContext, page: Page): Promise<void> {
  const devtools = await context.newCDPSession(page);
  try {
    const { windowId } = await devtools.send('Browser.getWindowForTarget');
    await devtools.send('Browser.setContentsSize', { windowId, ...desktop });
  } finally {
    await devtools.detach();
  }
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(desktop.width);
}

interface ServiceWorkerVersionUpdate {
  versions: { versionId: string; scriptURL: string; runningStatus?: string }[];
}

async function stopZoomWorkers(context: BrowserContext, page: Page): Promise<void> {
  const worker = await zoomWorker(context);
  const scriptUrl = worker.url();
  const versions: ServiceWorkerVersionUpdate['versions'] = [];
  const devtools = await context.newCDPSession(page);
  devtools.on('ServiceWorker.workerVersionUpdated', (event: ServiceWorkerVersionUpdate) => {
    versions.push(...event.versions);
  });
  try {
    await devtools.send('ServiceWorker.enable');
    let versionId: string | undefined;
    await expect
      .poll(() => {
        versionId = versions.find(
          (version) => version.scriptURL === scriptUrl && version.runningStatus === 'running',
        )?.versionId;
        return versionId ?? null;
      })
      .not.toBeNull();
    if (versionId === undefined) throw new Error('Zoom extension service worker was not running');
    await devtools.send('ServiceWorker.stopWorker', { versionId });
  } finally {
    await devtools.detach();
  }
}

async function zoomTo400(context: BrowserContext, page: Page): Promise<void> {
  const worker = await zoomWorker(context);
  const zoom = await worker.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((candidate) => candidate.url === url);
    if (tab?.id === undefined) throw new Error('Console tab not found');
    await chrome.tabs.setZoomSettings(tab.id, { mode: 'automatic', scope: 'per-tab' });
    await chrome.tabs.setZoom(tab.id, 4);
    return chrome.tabs.getZoom(tab.id);
  }, page.url());
  expect(zoom).toBeCloseTo(4);
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(narrow.width);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
}

describe.each(screens)('console accessibility at $path ($heading)', (screen) => {
  it.each(themes)(
    'REQ-256: axe reports zero WCAG 2.2 AA violations in %s',
    async (theme) => {
      if (browser === undefined) throw new Error('browser not started');
      for (const viewport of [desktop, narrow]) {
        const page = await browser.newPage({ viewport });
        try {
          await open(page, screen, theme);
          expect(await axeViolations(page), `${String(viewport.width)} CSS px`).toEqual([]);
        } finally {
          await page.close();
        }
      }
    },
    45_000,
  );

  it.each(themes)(
    'REQ-256: content and controls reflow at 320 CSS px in %s',
    async (theme) => {
      if (browser === undefined) throw new Error('browser not started');
      const page = await browser.newPage({ viewport: narrow });
      try {
        await open(page, screen, theme);
        expect(await reflowProblems(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    30_000,
  );

  it.each(themes)(
    'REQ-256: content and controls reflow at 400 percent browser zoom in %s',
    async (theme) => {
      const context = await zoomContext();
      const page = await context.newPage();
      try {
        await sizeDesktop(context, page);
        await open(page, screen, theme);
        await zoomTo400(context, page);
        await page.getByRole('heading', { level: 1, name: screen.heading }).waitFor();
        expect(await reflowProblems(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    45_000,
  );
});

describe('approval card tap targets', () => {
  it('REQ-363: every decision button is at least 44 by 44 CSS px at 390 px width', async () => {
    if (browser === undefined) throw new Error('browser not started');
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await open(
        page,
        { path: `/approve/${approval}`, heading: `Approval ${approval}`, ready: 'main figure' },
        'light',
      );
      const bar = page.getByRole('group', { name: 'Decision' });
      const button = (name: string): Locator => bar.getByRole('button', { name, exact: true });
      const small: string[] = [];
      const measure = async (names: string[]): Promise<void> => {
        for (const name of names) {
          const box = await button(name).boundingBox();
          if (box === null) throw new Error(`${name} has no box`);
          if (box.width < 44 || box.height < 44) {
            small.push(`${name}: ${String(box.width)} x ${String(box.height)}`);
          }
        }
      };
      await measure(['Approve', 'Reject']);
      // Opening a confirm sends nothing; the other tests share this approval.
      await button('Approve').click();
      await measure(['Back', 'Confirm approve']);
      await button('Back').click();
      await button('Reject').click();
      await measure(['Back', 'Confirm reject']);
      expect(small).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
});

describe('console 400 percent zoom extension worker', () => {
  it('REQ-256: wakes the zoom worker after Chromium stops it', async () => {
    const context = await zoomContext();
    const page = await context.newPage();
    try {
      await sizeDesktop(context, page);
      await page.goto(`${origin}/health?zoom-worker=wake`);
      await stopZoomWorkers(context, page);
      await zoomTo400(context, page);
    } finally {
      await page.close();
    }
  }, 45_000);
});

describe('console runs table at desktop width', () => {
  it.each(themes)(
    'REQ-256: runs table cells break only between words at 1280 CSS px in %s',
    async (theme) => {
      if (browser === undefined) throw new Error('browser not started');
      const page = await browser.newPage({ viewport: desktop });
      try {
        await open(page, { path: '/runs', heading: 'Runs', ready: 'tbody a' }, theme);
        // Each word must sit on one line: "Queue/d" or "webhoo/k" means the facet column
        // squeezed the table past its words (issue #642).
        const broken = await page.evaluate(() => {
          const found: string[] = [];
          for (const cell of document.querySelectorAll('main tbody td')) {
            const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
              if (node.parentElement?.closest('.visually-hidden') != null) continue;
              const text = node.textContent ?? '';
              for (const match of text.matchAll(/\S+/g)) {
                const range = document.createRange();
                range.setStart(node, match.index);
                range.setEnd(node, match.index + match[0].length);
                // A glyph from a fallback font ("…") sits a pixel off, so a new line is a box
                // that starts below another one ends, not just a different top.
                const boxes = [...range.getClientRects()].filter((r) => r.width > 0);
                const top = Math.max(...boxes.map((r) => r.top));
                const bottom = Math.min(...boxes.map((r) => r.bottom));
                if (boxes.length > 1 && top >= bottom - 1) found.push(match[0]);
              }
            }
          }
          return found;
        });
        expect(broken).toEqual([]);
        expect(await reflowProblems(page)).toEqual([]);
      } finally {
        await page.close();
      }
    },
    30_000,
  );
});
