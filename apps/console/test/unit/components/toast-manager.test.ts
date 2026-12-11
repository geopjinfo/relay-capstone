import { beforeEach, describe, expect, it, vi } from 'vitest';

// A fresh module per test stands in for a reset export: the queue and ready flag are module state.
async function fresh() {
  vi.resetModules();
  const mod = await import('../../../src/components/toast-manager.js');
  const add = vi.spyOn(mod.toastManager, 'add');
  const close = vi.spyOn(mod.toastManager, 'close');
  return { mod, add, close };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('toast manager queue (REQ-353, REQ-244)', () => {
  it('REQ-244: ops before ready are held, then replayed in order', async () => {
    const { mod, add, close } = await fresh();
    const a = mod.addToast({ id: 'a', title: 'A' });
    const b = mod.addToast({ id: 'b', title: 'B' });
    mod.closeToast('a');
    expect([a, b]).toEqual(['a', 'b']);
    expect(add).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const order: string[] = [];
    add.mockImplementation((o: { id?: string | undefined }) => {
      order.push(`add:${o.id ?? ''}`);
      return o.id ?? '';
    });
    close.mockImplementation((id?: string) => {
      order.push(`close:${id ?? ''}`);
    });
    mod.markToasterReady();
    expect(order).toEqual(['add:a', 'add:b', 'close:a']);
  });

  it('REQ-244: after ready, calls go straight to the manager', async () => {
    const { mod, add, close } = await fresh();
    mod.markToasterReady();
    mod.addToast({ id: 'c', title: 'C' });
    mod.closeToast('c');
    expect(add).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('c');
  });

  it('REQ-353: closeAllToasts closes every open id and not one already closed', async () => {
    const { mod, close } = await fresh();
    mod.markToasterReady();
    mod.addToast({ id: 'a', title: 'A' });
    mod.addToast({ id: 'b', title: 'B' });
    mod.addToast({ id: 'c', title: 'C' });
    mod.closeToast('b');
    close.mockClear();
    mod.closeAllToasts();
    expect(close.mock.calls.map((c: unknown[]) => c[0]).sort()).toEqual(['a', 'c']);
  });

  it('REQ-353: closeAllToasts before ready queues closes for toasts still waiting', async () => {
    const { mod, add, close } = await fresh();
    mod.addToast({ id: 'a', title: 'A' });
    mod.closeAllToasts();
    mod.markToasterReady();
    expect(add).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith('a');
  });
});
