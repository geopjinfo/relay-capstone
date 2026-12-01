import type { LazyGroup } from '../apps/console/bundle-budget.js';

export declare function initialFiles(
  dist: string,
  html: string,
): { files: string[]; missing: string[] };
export declare function groupOfFile(file: string, groups?: readonly LazyGroup[]): string | null;
export declare function checkBundle(
  dist: string,
  budget?: { initialKb: number; groups: readonly LazyGroup[] },
): { lines: string[]; failures: string[]; initialBytes: number };
