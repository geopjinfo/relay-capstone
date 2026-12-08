// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { KbDocument, KnowledgeBase, WorkspaceRole } from '@relay/contract';
import { KNOWLEDGE_BASE_LIMITS } from '@relay/contract';
import { afterEach, expect, it } from 'vitest';
import { isKnowledgeBaseName, KB_NAME_PATTERN } from '../../src/routes/knowledge-bases.js';
import { KB_UPLOAD_LIMITS } from '../../src/routes/knowledge-base-page.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

const FLAGS_ON: Responder = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_KNOWLEDGE_BASE',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'knowledge',
      },
    ],
  });

const BASE: KnowledgeBase = {
  name: 'handbook',
  embedding_model: 'text-embedding-3-small',
  created_by: 'ops@example.com',
  created_at: '2026-12-08T00:00:00.000Z',
};

const DOC: KbDocument = {
  id: '7',
  title: 'Refund policy',
  source: 'refunds.md',
  bytes: 2048,
  chunk_count: 3,
  created_by: 'ops@example.com',
  created_at: '2026-12-08T00:00:00.000Z',
};

// Any cached audit read: every write is an audit event, so each marks the audit reads stale.
const AUDIT_PROBE = ['audit', 'probe'] as const;

const session =
  (role: WorkspaceRole): Responder =>
  () =>
    json(200, { ...TEST_SESSION, workspace_role: role });

afterEach(() => {
  window.localStorage.clear();
});

it('REQ-475: the console keeps the api’s name rule and upload limits', () => {
  expect(KB_UPLOAD_LIMITS.documentBytes).toBe(KNOWLEDGE_BASE_LIMITS.documentBytes);
  expect(KB_UPLOAD_LIMITS.titleChars).toBe(KNOWLEDGE_BASE_LIMITS.titleChars);
  expect(KB_UPLOAD_LIMITS.sourceChars).toBe(KNOWLEDGE_BASE_LIMITS.sourceChars);
  const rule = new RegExp(`^(?:${KB_NAME_PATTERN})$`, 'v');
  for (const ok of ['handbook', 'a', 'kb_1.v2-x', '9'.repeat(64)]) {
    expect(rule.test(ok)).toBe(true);
    expect(isKnowledgeBaseName(ok)).toBe(true);
  }
  for (const bad of ['', 'Handbook', '_kb', '-kb', 'a b', 'a'.repeat(65)]) {
    expect(rule.test(bad)).toBe(false);
    expect(isKnowledgeBaseName(bad)).toBe(false);
  }
});

it('REQ-475: with the flag on, Integrations lists knowledge bases and an editor makes a new one', async () => {
  const user = userEvent.setup();
  let bases: KnowledgeBase[] = [BASE];
  const { calls, queryClient } = renderSignedIn({
    hash: '#/integrations',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /ops/flags': FLAGS_ON,
      'GET /knowledge-bases': () => json(200, { knowledge_bases: bases }),
      'POST /knowledge-bases': (call) => {
        const made = { ...BASE, name: 'faq' };
        expect(JSON.parse(call.body ?? '')).toEqual({ name: 'faq' });
        bases = [...bases, made];
        return json(201, made);
      },
    },
  });
  const card = within(
    (await screen.findAllByRole('article')).find(
      (a) => within(a).queryByRole('heading', { name: 'Knowledge bases' }) !== null,
    ) ?? document.body,
  );
  // The catalog card names both flags the retrieve step needs; only one is on here.
  expect(card.getByText('Off')).toBeVisible();
  expect(card.getByText('RELAY_EXT_CATALOG')).toBeInTheDocument();
  const section = within(await screen.findByRole('region', { name: 'Knowledge bases' }));
  expect(await section.findByText('handbook')).toBeVisible();
  expect(section.getByRole('link', { name: 'Documents in handbook' })).toHaveAttribute(
    'href',
    '#/knowledge/handbook',
  );
  expect(await axeViolations(document.body)).toEqual([]);

  queryClient.setQueryData(AUDIT_PROBE, 'before');
  await user.type(section.getByRole('textbox', { name: 'New knowledge base' }), 'faq');
  await user.click(section.getByRole('button', { name: 'Make it' }));
  expect(await section.findByText('Knowledge base faq made.')).toBeVisible();
  expect(queryClient.getQueryState(AUDIT_PROBE)?.isInvalidated).toBe(true);
  expect(await section.findByRole('link', { name: 'Documents in faq' })).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
});

it('REQ-475: a taken name shows the api’s refusal', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/integrations',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /ops/flags': FLAGS_ON,
      'GET /knowledge-bases': () => json(200, { knowledge_bases: [BASE] }),
      'POST /knowledge-bases': () =>
        apiError(409, 'knowledge_base_exists', 'A knowledge base named handbook already exists.'),
    },
  });
  const section = within(await screen.findByRole('region', { name: 'Knowledge bases' }));
  await user.type(section.getByRole('textbox', { name: 'New knowledge base' }), 'handbook');
  await user.click(section.getByRole('button', { name: 'Make it' }));
  expect(await section.findByText('A knowledge base named handbook already exists.')).toBeVisible();
});

it('REQ-475: a viewer or approver reads the list without the form, and the section is left out with the flag off', async () => {
  const viewer = renderSignedIn({
    hash: '#/integrations',
    routes: {
      'GET /auth/session': session('viewer'),
      'GET /ops/flags': FLAGS_ON,
      'GET /knowledge-bases': () => json(200, { knowledge_bases: [] }),
    },
  });
  const section = within(await screen.findByRole('region', { name: 'Knowledge bases' }));
  expect(await section.findByText('No knowledge base yet.')).toBeVisible();
  expect(section.queryByRole('textbox', { name: 'New knowledge base' })).toBeNull();
  viewer.unmount();

  const approver = renderSignedIn({
    hash: '#/integrations',
    routes: {
      'GET /auth/session': session('approver'),
      'GET /ops/flags': FLAGS_ON,
      'GET /knowledge-bases': () => json(200, { knowledge_bases: [BASE] }),
    },
  });
  const listed = within(await screen.findByRole('region', { name: 'Knowledge bases' }));
  expect(await listed.findByText('handbook')).toBeVisible();
  expect(listed.queryByRole('textbox', { name: 'New knowledge base' })).toBeNull();
  approver.unmount();

  const { calls } = renderSignedIn({ hash: '#/integrations' });
  expect(await screen.findByRole('heading', { name: 'Integrations', level: 1 })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Knowledge bases' })).toBeNull();
  expect(calls.some(({ path }) => path === '/knowledge-bases')).toBe(false);
});

it('REQ-475: a base page lists documents and uploads pasted text with its title and source', async () => {
  const user = userEvent.setup();
  let docs: KbDocument[] = [DOC];
  const { calls, queryClient } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: docs }),
      'POST /knowledge-bases/handbook/documents': (call) => {
        const body: unknown = JSON.parse(call.body ?? '');
        expect(body).toEqual({
          title: 'Shipping',
          source: 'https://example.com/ship',
          text: 'Ships in 2 days.',
        });
        const added = { ...DOC, id: '8', title: 'Shipping', chunk_count: 1 };
        docs = [added, ...docs];
        return json(201, added);
      },
    },
  });
  expect(
    await screen.findByRole('heading', { name: 'Knowledge base handbook', level: 1 }),
  ).toBeVisible();
  expect(document.title).toBe('handbook knowledge base · Relay');
  expect(await screen.findByRole('heading', { name: 'Refund policy', level: 3 })).toBeVisible();
  expect(screen.getByText('2 KB, 3 chunks, added', { exact: false })).toBeVisible();
  expect(screen.getByText('text-embedding-3-small')).toBeVisible();
  expect(screen.getByText('From refunds.md')).toBeVisible();
  expect(screen.getAllByText('by ops@example.com', { exact: false })).toHaveLength(2);
  expect(screen.getByText('knowledge_base: handbook')).toBeVisible();
  expect(await axeViolations(document.body)).toEqual([]);
  queryClient.setQueryData(AUDIT_PROBE, 'before');

  const form = within(screen.getByRole('form', { name: 'Add a document' }));
  await user.type(form.getByRole('textbox', { name: 'Title' }), 'Shipping');
  await user.type(
    form.getByRole('textbox', { name: 'Source (optional)' }),
    'https://example.com/ship',
  );
  await user.type(form.getByRole('textbox', { name: 'Text' }), 'Ships in 2 days.');
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(await form.findByText('Shipping added in 1 chunk.')).toBeVisible();
  expect(queryClient.getQueryState(AUDIT_PROBE)?.isInvalidated).toBe(true);
  expect(await screen.findByRole('heading', { name: 'Shipping', level: 3 })).toBeVisible();
  const upload = calls.find((c) => c.method === 'POST');
  expect(upload?.path).toBe('/knowledge-bases/handbook/documents');
});

it('REQ-475: a text file fills the upload and names its source; a non-UTF-8 file is refused before any call', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [] }),
      'POST /knowledge-bases/handbook/documents': (call) => {
        expect(JSON.parse(call.body ?? '')).toEqual({
          title: 'Returns',
          source: 'returns.txt',
          text: 'Returns within 30 days.',
        });
        return json(201, { ...DOC, title: 'Returns', chunk_count: 1 });
      },
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Add a document' }));
  expect(await screen.findByText('No documents yet.')).toBeVisible();
  await user.type(form.getByRole('textbox', { name: 'Title' }), 'Returns');
  const picker = form.getByLabelText('Or a text file');

  await user.upload(picker, new File([new Uint8Array([0xff, 0xfe, 0x00])], 'scan.txt'));
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(
    await form.findByText("scan.txt isn't UTF-8 text. Save it as plain text and choose it again."),
  ).toBeVisible();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);

  await user.upload(picker, new File(['Returns within 30 days.'], 'returns.txt'));
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(await form.findByText('Returns added in 1 chunk.')).toBeVisible();
});

it('REQ-475: an embeddings failure says nothing was stored, and blank text never leaves the browser', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [] }),
      'POST /knowledge-bases/handbook/documents': () =>
        apiError(502, 'embedding_upstream_failed', 'upstream 503'),
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Add a document' }));
  await user.type(form.getByRole('textbox', { name: 'Title' }), 'Empty');
  await user.type(form.getByRole('textbox', { name: 'Text' }), '   ');
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(await form.findByText('Paste the text or choose a text file.')).toBeVisible();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);

  await user.type(form.getByRole('textbox', { name: 'Text' }), 'Some words.');
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(
    await form.findByText(
      'The embeddings service failed or took too long, so nothing was stored. Try again.',
    ),
  ).toBeVisible();
});

it('REQ-475: removing a document asks first, then shows what is left', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [DOC] }),
      'DELETE /knowledge-bases/handbook/documents/7': () => json(200, { documents: [] }),
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Remove Refund policy' }));
  const dialog = within(await screen.findByRole('alertdialog', { name: 'Remove this document?' }));
  await user.click(dialog.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText('No documents yet.')).toBeVisible();
  expect(screen.getByText('Refund policy removed.')).toBeVisible();
  await waitFor(() => {
    expect(
      screen.getByRole('heading', { name: 'Knowledge base handbook', level: 1 }),
    ).toHaveFocus();
  });
});

it('REQ-475: removing the base needs its name typed, then returns to Integrations', async () => {
  const user = userEvent.setup();
  const { calls, queryClient } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('owner'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [] }),
      'DELETE /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases': () => json(200, { knowledge_bases: [] }),
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Remove handbook' }));
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Remove this knowledge base?' }),
  );
  const confirm = dialog.getByRole('button', { name: 'Remove' });
  await user.click(confirm);
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  await user.type(dialog.getByRole('textbox'), 'handbook');
  await user.click(confirm);
  await waitFor(() => {
    expect(window.location.hash).toBe('#/integrations');
  });
  // A base remade under the same name starts from a fresh read, not the removed one's.
  await waitFor(() => {
    expect(queryClient.getQueryData(['knowledge-bases', 'handbook', 'documents'])).toBeUndefined();
  });
});

it('REQ-475: a viewer reads documents without upload or remove, and an unknown base says so', async () => {
  const viewer = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('viewer'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [DOC] }),
    },
  });
  expect(await screen.findByRole('heading', { name: 'Refund policy', level: 3 })).toBeVisible();
  expect(screen.queryByRole('form', { name: 'Add a document' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  viewer.unmount();

  const { calls } = renderSignedIn({
    hash: '#/knowledge/gone',
    routes: {
      'GET /knowledge-bases/gone': () =>
        apiError(404, 'not_found', 'No knowledge base named gone.'),
    },
  });
  expect(
    await screen.findByText('There is no knowledge base named gone in this workspace.'),
  ).toBeVisible();
  expect(calls.some(({ path }) => path === '/knowledge-bases/gone/documents')).toBe(false);
});

it('REQ-475: over 1 MiB, a NUL or a blank title is refused before any call', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: [] }),
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Add a document' }));
  const title = form.getByRole('textbox', { name: 'Title' });
  const text = form.getByRole('textbox', { name: 'Text' });
  const add = form.getByRole('button', { name: 'Add document' });

  await user.type(title, '   ');
  fireEvent.change(text, { target: { value: 'Some words.' } });
  await user.click(add);
  expect(await form.findByText('Give the document a title.')).toBeVisible();

  await user.clear(title);
  await user.type(title, 'Big');
  // 600,000 two-byte characters: under the character count, over 1 MiB of UTF-8.
  fireEvent.change(text, { target: { value: 'é'.repeat(600_000) } });
  await user.click(add);
  expect(
    await form.findByText('The text is over 1 MiB. Split it into smaller documents.'),
  ).toBeVisible();

  fireEvent.change(text, { target: { value: 'a\u0000b' } });
  await user.click(add);
  expect(
    await form.findByText(
      'The text holds a NUL character, which Relay can’t store. Remove it first.',
    ),
  ).toBeVisible();

  fireEvent.change(text, { target: { value: '' } });
  await user.upload(
    form.getByLabelText('Or a text file'),
    new File([new Uint8Array(1024 * 1024 + 1).fill(0x61)], 'huge.txt'),
  );
  await user.click(add);
  expect(
    await form.findByText('huge.txt is over 1 MiB. Split it into smaller documents.'),
  ).toBeVisible();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
});

it('REQ-475: an upload with no answer says it may still land and rereads the list', async () => {
  const user = userEvent.setup();
  let docs: KbDocument[] = [];
  const { calls } = renderSignedIn({
    hash: '#/knowledge/handbook',
    routes: {
      'GET /auth/session': session('editor'),
      'GET /knowledge-bases/handbook': () => json(200, BASE),
      'GET /knowledge-bases/handbook/documents': () => json(200, { documents: docs }),
      'POST /knowledge-bases/handbook/documents': () => {
        // The api stores it, but the answer never reaches the console.
        docs = [DOC];
        throw new TypeError('network down');
      },
    },
  });
  const form = within(await screen.findByRole('form', { name: 'Add a document' }));
  await user.type(form.getByRole('textbox', { name: 'Title' }), 'Refund policy');
  await user.type(form.getByRole('textbox', { name: 'Text' }), 'Refunds within 30 days.');
  await user.click(form.getByRole('button', { name: 'Add document' }));
  expect(
    await form.findByText(
      'No answer came back, so the document may still be added. Check the list below before adding it again.',
    ),
  ).toBeVisible();
  expect(await screen.findByRole('heading', { name: 'Refund policy', level: 3 })).toBeVisible();
  expect(calls.filter((c) => c.path === '/knowledge-bases/handbook/documents')).toHaveLength(3);
});

it('REQ-475: a name the api’s rule refuses is not a base, and nothing is asked for', async () => {
  const { calls } = renderSignedIn({ hash: '#/knowledge/Handbook' });
  expect(
    await screen.findByText('There is no knowledge base named Handbook in this workspace.'),
  ).toBeVisible();
  expect(calls.some(({ path }) => path.startsWith('/knowledge-bases'))).toBe(false);
});
