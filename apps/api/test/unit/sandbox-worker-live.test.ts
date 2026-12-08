import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { answerLiveCalls, LiveAnswer, type LiveBridge } from '../../src/sandbox-worker.js';

// REQ-338, D-1853: the api's end of a live simulation's channel.

const Reply = z.object({ id: z.int(), answer: LiveAnswer });
const open: MessagePort[] = [];
afterEach(() => {
  for (const p of open.splice(0)) p.close();
});

function channel(live: LiveBridge) {
  const { port1, port2 } = new MessageChannel();
  open.push(port1, port2);
  const stop = vi.fn();
  const onError = vi.fn();
  answerLiveCalls(port1, live, onError, stop);
  const replies: z.infer<typeof Reply>[] = [];
  port2.on('message', (raw: unknown) => replies.push(Reply.parse(raw)));
  const send = (id: number) => {
    port2.postMessage({
      id,
      nodeId: 'first',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 64,
      temperature: 0,
    });
  };
  return { port2, stop, onError, replies, send };
}

const answer: LiveAnswer = {
  kind: 'answer',
  text: '{}',
  model: 'm',
  finishReason: 'stop',
  usage: { prompt: 1, completion: 1 },
};

describe('live calls on the main thread (REQ-338)', () => {
  it('REQ-338: an answer made before sending gives its slot back; a sent call keeps it', async () => {
    const answers: LiveAnswer[] = [
      { kind: 'refused', code: 'invalid_request', message: 'no route', unsent: true },
      answer,
      answer,
    ];
    const complete = vi.fn(() => Promise.resolve(answers.shift() ?? answer));
    const c = channel({ maxCalls: 1, complete });
    for (const id of [1, 2, 3]) {
      c.send(id);
      await vi.waitFor(() => {
        expect(c.replies).toHaveLength(id);
      });
    }
    // The unsent refusal didn't use the one call, the next went out, and the third is over the cap.
    expect(complete).toHaveBeenCalledTimes(2);
    expect(c.replies.map((r) => r.answer.kind)).toEqual(['refused', 'answer', 'refused']);
    expect(c.replies[2]?.answer).toMatchObject({ code: 'ai_budget_exceeded' });
  });

  it('REQ-338: a second call while the first is still out is refused at a cap of 1', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const complete = vi.fn(async () => {
      await held;
      return answer;
    });
    const c = channel({ maxCalls: 1, complete });
    c.send(1);
    c.send(2);
    await vi.waitFor(() => {
      expect(c.replies).toHaveLength(1);
    });
    expect(c.replies[0]).toMatchObject({ id: 2, answer: { code: 'ai_budget_exceeded' } });
    release();
    await vi.waitFor(() => {
      expect(c.replies).toHaveLength(2);
    });
    expect(c.replies[1]).toMatchObject({ id: 1, answer: { kind: 'answer' } });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('REQ-338: a malformed call with an id is refused at once; one with no id stops the simulation', async () => {
    const complete = vi.fn(() => Promise.resolve(answer));
    const c = channel({ maxCalls: 10, complete });
    c.port2.postMessage({ id: 7, nodeId: 42 });
    await vi.waitFor(() => {
      expect(c.replies).toHaveLength(1);
    });
    expect(c.replies[0]).toMatchObject({ id: 7, answer: { kind: 'refused', unsent: true } });
    expect(c.stop).not.toHaveBeenCalled();
    c.port2.postMessage({ nodeId: 'first' });
    await vi.waitFor(() => {
      expect(c.stop).toHaveBeenCalledTimes(1);
    });
    expect(complete).not.toHaveBeenCalled();
    expect(c.onError).toHaveBeenCalledTimes(1);
  });
});
