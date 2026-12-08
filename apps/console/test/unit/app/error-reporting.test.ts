import { afterEach, describe, expect, it } from 'vitest';
import {
  installErrorReporting,
  reportConsoleError,
  toClientErrorReport,
} from '../../../src/app/error-reporting.js';

let uninstall: (() => void) | undefined;
afterEach(() => {
  uninstall?.();
  uninstall = undefined;
});

function withStack(name: string, message: string, stack: string): Error {
  const err = new Error(message);
  err.name = name;
  err.stack = stack;
  return err;
}

describe('console errors to Sentry (REQ-474)', () => {
  it('REQ-474: a report holds the type and frames, never the message', () => {
    const err = withStack(
      'TypeError',
      'cannot read alice@example.com',
      'TypeError: cannot read alice@example.com\n    at render (https://h/console/assets/a.js:1:2)\n    at https://h/console/assets/b.js:3:4',
    );
    const report = toClientErrorReport('page', err);
    expect(report).toEqual({
      source: 'page',
      name: 'TypeError',
      frames: [
        '    at render (https://h/console/assets/a.js:1:2)',
        '    at https://h/console/assets/b.js:3:4',
      ],
    });
    expect(JSON.stringify(report)).not.toContain('alice@example.com');
    const sneaky = withStack(
      'Error',
      'bad row\n    at evil (/secret/sk_live_1:1:2)',
      'Error: bad row\n    at evil (/secret/sk_live_1:1:2)\n    at real (https://h/a.js:1:2)',
    );
    expect(toClientErrorReport('page', sneaky)?.frames).toEqual([
      '    at real (https://h/a.js:1:2)',
    ]);
  });

  it('REQ-474: Firefox and Safari frames are rewritten to the V8 form; a non-Error sends nothing', () => {
    const err = withStack('RangeError', 'x', 'render@https://h/a.js:1:2\n@https://h/b.js:3:4\n');
    expect(toClientErrorReport('section', err)?.frames).toEqual([
      '    at render (https://h/a.js:1:2)',
      '    at https://h/b.js:3:4',
    ]);
    const safari = withStack('Error', 'x', 'global code@https://h/a.js:5:6');
    expect(toClientErrorReport('page', safari)?.frames).toEqual([
      '    at global code (https://h/a.js:5:6)',
    ]);
    expect(toClientErrorReport('rejection', 'a string')).toBeNull();
    expect(toClientErrorReport('rejection', { message: 'x' })).toBeNull();
  });

  it('REQ-474: posts same-origin to /ops/client-errors once per distinct error, ten at most, and never throws', async () => {
    const sent: { url: string; body: string }[] = [];
    uninstall = installErrorReporting((input, init) => {
      sent.push({
        url: typeof input === 'string' ? input : '',
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return Promise.reject(new Error('offline'));
    });
    const err = withStack('Error', 'x', 'Error: x\n    at a (https://h/a.js:1:2)');
    reportConsoleError('page', err);
    reportConsoleError('page', err);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe('/ops/client-errors');
    expect(sent[0]?.body).not.toContain('"x"');
    for (let i = 0; i < 20; i += 1) {
      reportConsoleError(
        'page',
        withStack('Error', 'x', `Error: x\n    at f${String(i)} (https://h/a.js:1:2)`),
      );
    }
    expect(sent).toHaveLength(10);
    await Promise.resolve();
  });

  it('REQ-474: before installation, and after, reporting does nothing', () => {
    expect(() => {
      reportConsoleError('page', new Error('x'));
    }).not.toThrow();
    const sent: unknown[] = [];
    const undo = installErrorReporting((input) => {
      sent.push(input);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    undo();
    reportConsoleError('page', new Error('after'));
    expect(sent).toEqual([]);
  });

  it('REQ-474: at most 50 frames of 500 characters each, and a changed message never becomes a frame', () => {
    const many = Array.from({ length: 60 }, (_, i) => `    at f${String(i)} (https://h/a.js:1:2)`);
    const long = `    at ${'x'.repeat(600)} (https://h/a.js:1:2)`;
    const report = toClientErrorReport(
      'page',
      withStack('Error', 'x', ['Error: x', long, ...many].join('\n')),
    );
    expect(report?.frames).toHaveLength(50);
    expect(report?.frames[0]).toHaveLength(500);
    // The stack was taken before the message changed, so it no longer starts with it: the top
    // frame stays, and an old message line shaped like a Safari frame is not read as one.
    const changed = withStack(
      'Error',
      'x',
      'Error: mail alice@host:1:2\n    at top (https://h/a.js:1:2)\n    at next (https://h/a.js:3:4)',
    );
    changed.message = 'two\nlines';
    expect(toClientErrorReport('page', changed)?.frames).toEqual([
      '    at top (https://h/a.js:1:2)',
      '    at next (https://h/a.js:3:4)',
    ]);
  });
});
