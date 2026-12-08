import { describe, expect, it } from 'vitest';
import { addCheckFirst, isCheckedFirst, isSendNode, type PatternNode } from '../../src/index.js';

const post = (id: string, next: string | null = null): PatternNode => ({
  id,
  type: 'http_request',
  params: { method: 'POST', url: 'https://hooks.example.test/notes', body: { key: 'k' } },
  next,
});
const def = (entry: string, nodes: PatternNode[]) => ({ id: 'wf', entry, nodes, extra: 1 });
const LOOKUP = {
  url: 'https://hooks.example.test/notes?key=k',
  field: 'body.count',
  op: 'equals' as const,
  value: '0',
};

describe('check-before-send pattern', () => {
  it('REQ-481: puts a GET lookup and a condition in front of the send, and repoints every way in', () => {
    const before = def('start', [
      {
        id: 'start',
        type: 'condition',
        params: { left: '1', op: 'equals', right: '1' },
        on_true: 'send',
        on_false: 'send',
      },
      post('send', 'done'),
      { id: 'done', type: 'notify', params: {}, next: null },
    ]);
    const result = addCheckFirst(before, 'send', {
      ...LOOKUP,
      headers: { Accept: 'application/json' },
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.lookupId).toBe('send_lookup');
    expect(result.checkId).toBe('send_check');
    expect(result.definition.entry).toBe('start');
    expect(result.definition.nodes.map((n) => n.id)).toEqual([
      'start',
      'send_lookup',
      'send_check',
      'send',
      'done',
    ]);
    expect(result.definition.nodes[0]).toMatchObject({
      on_true: 'send_lookup',
      on_false: 'send_lookup',
    });
    expect(result.definition.nodes[1]).toEqual({
      id: 'send_lookup',
      type: 'http_request',
      params: {
        method: 'GET',
        url: LOOKUP.url,
        headers: { Accept: 'application/json' },
      },
      next: 'send_check',
    });
    // Sends when nothing was found, else goes where the send would have gone.
    expect(result.definition.nodes[2]).toEqual({
      id: 'send_check',
      type: 'condition',
      params: { left: '{{nodes.send_lookup.output.body.count}}', op: 'equals', right: '0' },
      on_true: 'send',
      on_false: 'done',
    });
    expect(result.definition.nodes[3]).toEqual(post('send', 'done'));
    expect(result.definition).toMatchObject({ id: 'wf', extra: 1 });
    expect(isCheckedFirst(result.definition, 'send')).toBe(true);
    // The caller's definition is untouched.
    expect(before.nodes[0]).toMatchObject({ on_true: 'send' });
  });

  it('REQ-481: a send at the entry moves the entry to its lookup', () => {
    const result = addCheckFirst(def('send', [post('send')]), 'send', LOOKUP);
    if (!result.ok) throw new Error(result.reason);
    expect(result.definition.entry).toBe('send_lookup');
    expect(result.definition.nodes[1]).toMatchObject({ on_false: null });
  });

  it('REQ-481: refuses a read, an unknown node, a send already checked, a taken id and a bad field', () => {
    const get: PatternNode = {
      id: 'read',
      type: 'http_request',
      params: { method: 'GET', url: 'https://x.test' },
      next: null,
    };
    expect(addCheckFirst(def('read', [get]), 'read', LOOKUP)).toEqual({
      ok: false,
      reason: 'not_a_send',
    });
    expect(addCheckFirst(def('send', [post('send')]), 'ghost', LOOKUP)).toEqual({
      ok: false,
      reason: 'not_a_send',
    });
    const once = addCheckFirst(def('send', [post('send')]), 'send', LOOKUP);
    if (!once.ok) throw new Error(once.reason);
    expect(addCheckFirst(once.definition, 'send', LOOKUP)).toEqual({
      ok: false,
      reason: 'already_checked',
    });
    expect(addCheckFirst(def('send', [post('send'), post('send_check')]), 'send', LOOKUP)).toEqual({
      ok: false,
      reason: 'id_taken',
    });
    for (const field of ['', 'body..count', 'body.count}}', '{{x}}', 'body count']) {
      expect(
        addCheckFirst(def('send', [post('send')]), 'send', { ...LOOKUP, field }),
        field,
      ).toEqual({
        ok: false,
        reason: 'bad_field',
      });
    }
  });

  it('REQ-481: only a condition on a GET lookup, with the send on one branch, counts as checked', () => {
    const lookup: PatternNode = {
      id: 'look',
      type: 'http_request',
      params: { method: 'GET', url: 'https://x.test' },
      next: 'gate',
    };
    const gate = (
      params: Record<string, unknown>,
      on_true: string | null,
      on_false: string | null,
    ): PatternNode => ({
      id: 'gate',
      type: 'condition',
      params: { op: 'equals', right: '0', ...params },
      on_true,
      on_false,
    });
    const ref = { left: '{{ nodes.look.output.body.count }}' };
    const shaped = (g: PatternNode, extra: PatternNode[] = []) =>
      def('look', [lookup, g, post('send'), ...extra]);
    expect(isCheckedFirst(shaped(gate(ref, 'send', null)), 'send')).toBe(true);
    // The guide's other orientation: right side and the send on the false branch.
    expect(
      isCheckedFirst(
        shaped(gate({ left: '0', right: '{{nodes.look.output.body.count}}' }, null, 'send')),
        'send',
      ),
    ).toBe(true);
    // Both branches to the send: the condition decides nothing.
    expect(isCheckedFirst(shaped(gate(ref, 'send', 'send')), 'send')).toBe(false);
    // A path the engine can't read (an empty segment) proves nothing.
    expect(
      isCheckedFirst(shaped(gate({ left: '{{nodes.look.output..count}}' }, 'send', null)), 'send'),
    ).toBe(false);
    // A condition on something that isn't a GET lookup.
    expect(
      isCheckedFirst(shaped(gate({ left: '{{trigger.body.count}}' }, 'send', null)), 'send'),
    ).toBe(false);
    const postLookup = { ...lookup, params: { method: 'POST', url: 'https://x.test' } };
    expect(
      isCheckedFirst(def('look', [postLookup, gate(ref, 'send', null), post('send')]), 'send'),
    ).toBe(false);
    // A second way in that skips the check.
    const bypass: PatternNode = { id: 'other', type: 'notify', params: {}, next: 'send' };
    expect(isCheckedFirst(shaped(gate(ref, 'send', null), [bypass]), 'send')).toBe(false);
    // The entry has no way in to check.
    expect(isCheckedFirst(def('send', [post('send')]), 'send')).toBe(false);
  });

  it("REQ-481: refuses a send id a template can't name and a send that loops to itself", () => {
    expect(addCheckFirst(def('crm.note', [post('crm.note')]), 'crm.note', LOOKUP)).toEqual({
      ok: false,
      reason: 'bad_id',
    });
    expect(addCheckFirst(def('send', [post('send', 'send')]), 'send', LOOKUP)).toEqual({
      ok: false,
      reason: 'self_loop',
    });
  });

  it('REQ-481: a loop back into the send goes through the check every time', () => {
    const looped = def('send', [
      post('send', 'again'),
      { id: 'again', type: 'delay', params: { seconds: 1 }, next: 'send' },
    ]);
    const result = addCheckFirst(looped, 'send', LOOKUP);
    if (!result.ok) throw new Error(result.reason);
    expect(result.definition.nodes.find((n) => n.id === 'again')?.next).toBe('send_lookup');
    expect(isCheckedFirst(result.definition, 'send')).toBe(true);
  });

  it('REQ-481: a condition reached without passing its lookup again reads a stale answer, so it does not count', () => {
    const lookup: PatternNode = {
      id: 'look',
      type: 'http_request',
      params: { method: 'GET', url: 'https://x.test' },
      next: 'gate',
    };
    const gate: PatternNode = {
      id: 'gate',
      type: 'condition',
      params: { left: '{{nodes.look.output.body.count}}', op: 'equals', right: '0' },
      on_true: 'send',
      on_false: null,
    };
    // The loop comes back to the condition, skipping the lookup.
    const back: PatternNode = { id: 'back', type: 'delay', params: { seconds: 1 }, next: 'gate' };
    expect(isCheckedFirst(def('look', [lookup, gate, post('send', 'back'), back]), 'send')).toBe(
      false,
    );
    // A step between the lookup and the condition: the condition's way in isn't the lookup.
    const between: PatternNode = { id: 'mid', type: 'delay', params: { seconds: 1 }, next: 'gate' };
    expect(
      isCheckedFirst(
        def('look', [{ ...lookup, next: 'mid' }, between, gate, post('send')]),
        'send',
      ),
    ).toBe(false);
  });

  it('REQ-481: every side effect but an HTTP GET is a send', () => {
    expect(isSendNode(post('a'))).toBe(true);
    expect(isSendNode({ id: 'a', type: 'http_request', params: { method: 'GET' } })).toBe(false);
    expect(isSendNode({ id: 'a', type: 'notify' })).toBe(true);
    expect(isSendNode({ id: 'a', type: 'order_action' })).toBe(true);
    expect(isSendNode({ id: 'a', type: 'ai' })).toBe(false);
  });
});

describe('check-before-send for first-party steps', () => {
  it('REQ-473: an Airtable record or a Notion page is a send that may repeat, so a lookup can go in front', () => {
    for (const type of ['airtable_create_record', 'notion_create_page']) {
      const step: PatternNode = { id: 'send', type, params: {}, next: null };
      expect(isSendNode(step), type).toBe(true);
      expect(addCheckFirst(def('send', [step]), 'send', LOOKUP).ok, type).toBe(true);
    }
  });

  it('REQ-487: a Slack message or a Sheets row is a send that may repeat, so a lookup can go in front', () => {
    for (const type of ['slack_message', 'sheets_append_row']) {
      const step: PatternNode = { id: 'send', type, params: {}, next: null };
      expect(isSendNode(step), type).toBe(true);
      const result = addCheckFirst(def('send', [step]), 'send', LOOKUP);
      expect(result.ok, type).toBe(true);
      if (result.ok) expect(isCheckedFirst(result.definition, 'send'), type).toBe(true);
    }
  });
});
