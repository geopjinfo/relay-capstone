import { createContext } from 'react';

/**
 * The builder bar's two open spots (D-2355): the page draws the bar before the workflow loads,
 * and the editor fills the right end of the title row and the tools row once it has a draft.
 */
export interface BarSlots {
  readonly actions: HTMLElement | null;
  readonly tools: HTMLElement | null;
}

export const BarSlotsContext = createContext<BarSlots>({ actions: null, tools: null });
