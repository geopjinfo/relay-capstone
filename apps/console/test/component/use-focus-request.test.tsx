// @vitest-environment jsdom
import '../support/dom.js';
import { act, renderHook } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useFocusRequest } from '../../src/hooks/use-focus-request.js';

describe('useFocusRequest (REQ-041)', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('REQ-345: a request moves focus once; the next answer of the mutation leaves focus alone', () => {
    const target = document.createElement('p');
    target.tabIndex = -1;
    const other = document.createElement('button');
    document.body.append(target, other);
    const ref = createRef<HTMLElement>();
    ref.current = target;
    const { result, rerender } = renderHook(({ ready }) => useFocusRequest(ready), {
      initialProps: { ready: true },
    });
    act(() => {
      result.current(ref);
    });
    expect(target).toHaveFocus();

    other.focus();
    rerender({ ready: false });
    rerender({ ready: true });
    expect(other).toHaveFocus();
  });
});
