import { describe, expect, it } from 'vitest';
import { DIALOG_BACKDROP, dialogPopup, SHEET_POPUP } from '../../../src/components/dialog-frame.js';

describe('dialog frame', () => {
  it('REQ-795: a dialog springs in on the shared frame and its scrim fades', () => {
    expect(DIALOG_BACKDROP.split(' ')).toEqual(expect.arrayContaining(['scrim', 'scrim-fade']));
    for (const at of ['centre', 'top'] as const) {
      const cls = dialogPopup({ at }).split(' ');
      expect(cls).toEqual(
        expect.arrayContaining(['overlay-spring', 'rounded-dialog', 'border-border-strong', 'p-4']),
      );
    }
    expect(SHEET_POPUP.split(' ')).toContain('sheet-slide');
  });

  it('REQ-795: a centred dialog scrolls whole; a top one keeps its field still', () => {
    expect(dialogPopup().split(' ')).toEqual(
      expect.arrayContaining(['top-1/2', 'overflow-y-auto', 'w-[28rem]']),
    );
    expect(dialogPopup({ width: 'lg', at: 'top' }).split(' ')).toEqual(
      expect.arrayContaining(['top-[15vh]', 'overflow-hidden', 'w-[36rem]']),
    );
  });
});
