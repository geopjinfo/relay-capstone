import { createContext } from 'react';

/**
 * The spot in the shell's top bar a full-bleed page fills with its own title row (D-2364), so
 * the builder shows one bar like the app preview. Null on every other page and outside the shell.
 */
export const ShellSlotContext = createContext<HTMLElement | null>(null);
