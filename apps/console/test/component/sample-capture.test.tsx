// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const AT = '2026-12-08T10:00:00.000Z';
const TOKEN = 'A'.repeat(43);
const CAPTURE = {
  id: 'cap_000000000000000000000001',
  name: 'From the shop',
  status: 'waiting',
  created_by: 'user:usr_1',
  created_at: AT,
  expires_at: '2026-12-08T10:10:00.000Z',
  sample_id: null,
};
const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});

async function openBuilder(
  options: {
    captureOn?: boolean;
    profile?: 'production' | 'graded';
    routes?: Record<string, Responder>;
  } = {},
) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () =>
        json(200, {
          profile: options.profile ?? 'production',
          flags: [flag('RELAY_SAMPLE_CAPTURE', options.captureOn ?? true)],
        }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
      [`POST /workflows/${WF}/sample-captures`]: () =>
        json(201, { ...CAPTURE, token: TOKEN, path: `/capture/${TOKEN}` }),
      ...options.routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  return { ...view, panel, user: userEvent.setup() };
}

const posts = (calls: Recorded[]) =>
  calls.filter((c) => c.method === 'POST' && c.path.endsWith('/sample-captures'));

describe('capture a sample from a real request (REQ-336)', () => {
  it('REQ-336: opens a capture address named after the sample, shows it once with a curl, and loads the captured body', async () => {
    let checks = 0;
    const { panel, user, calls } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/sample-captures/${CAPTURE.id}`]: () => {
          checks += 1;
          return json(
            200,
            checks < 2 ? CAPTURE : { ...CAPTURE, status: 'captured', sample_id: 'smp_cap1' },
          );
        },
        [`GET /workflows/${WF}/samples/smp_cap1`]: () =>
          json(200, {
            id: 'smp_cap1',
            kind: 'trigger',
            node_id: null,
            name: 'From the shop',
            contains_personal_data: true,
            source_run_id: null,
            created_by: 'user:usr_1',
            created_at: AT,
            updated_at: AT,
            expires_at: AT,
            data: { order_id: 'ord_9' },
          }),
      },
    });
    await user.type(within(panel).getByLabelText('Sample name'), 'From the shop');
    await user.click(within(panel).getByRole('button', { name: 'Capture from a real request' }));
    const address = await within(panel).findByRole('group', { name: 'Capture address' });
    expect(JSON.parse(posts(calls)[0]?.body ?? 'null')).toEqual({ name: 'From the shop' });
    const url = `${window.location.origin}/capture/${TOKEN}`;
    expect(within(address).getByText(url)).toBeInTheDocument();
    expect(within(address).getByText(new RegExp(`^curl -X POST '${url}'`))).toBeInTheDocument();
    expect(
      within(address).getByRole('button', { name: 'Copy the capture address' }),
    ).toBeInTheDocument();
    expect(within(panel).getByText('Waiting for the request…')).toBeInTheDocument();
    expect(await axeViolations(panel)).toEqual([]);
    expect(
      await within(panel).findByText(
        'Captured "From the shop". It is saved and loaded as the trigger body.',
        {},
        { timeout: 6_000 },
      ),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole('group', { name: 'Capture address' })).toBeNull();
    expect(screen.queryByText(new RegExp(TOKEN))).toBeNull();
    const body = within(panel).getByLabelText('Sample trigger body (JSON)');
    if (!(body instanceof HTMLTextAreaElement)) throw new Error('no trigger body');
    expect(JSON.parse(body.value)).toEqual({ order_id: 'ord_9' });
    expect(
      within(panel).getByRole('button', { name: 'Capture another request' }),
    ).toBeInTheDocument();
  });

  it('REQ-336: an address that expires unused says so and offers a new one', async () => {
    const { panel, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/sample-captures/${CAPTURE.id}`]: () =>
          json(200, { ...CAPTURE, status: 'expired' }),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Capture from a real request' }));
    expect(
      await within(panel).findByText(
        'The address expired without a request. Capture again to get a new one.',
      ),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole('group', { name: 'Capture address' })).toBeNull();
  });

  it('REQ-336: an unnamed capture is called "Captured request", and Stop waiting hides the address', async () => {
    const { panel, user, calls } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/sample-captures/${CAPTURE.id}`]: () => json(200, CAPTURE),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Capture from a real request' }));
    const address = await within(panel).findByRole('group', { name: 'Capture address' });
    expect(JSON.parse(posts(calls)[0]?.body ?? 'null')).toEqual({ name: 'Captured request' });
    await user.click(within(address).getByRole('button', { name: 'Stop waiting' }));
    expect(within(panel).queryByRole('group', { name: 'Capture address' })).toBeNull();
    expect(
      within(panel).getByRole('button', { name: 'Capture from a real request' }),
    ).toBeInTheDocument();
  });

  it('REQ-336: the button is absent with the flag off and under graded', async () => {
    for (const options of [{ captureOn: false }, { profile: 'graded' as const }]) {
      const { panel, calls, unmount } = await openBuilder(options);
      expect(
        within(panel).queryByRole('button', { name: 'Capture from a real request' }),
      ).toBeNull();
      expect(posts(calls)).toHaveLength(0);
      unmount();
    }
  });
});
