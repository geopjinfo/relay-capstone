import type { DrillOptions, PhaseReport } from './noisy-neighbour-plan.mjs';

export declare function runDrill(
  options: DrillOptions,
  databaseUrl: string,
  settings?: { readonly worldPort?: number; readonly log?: (line: string) => void },
): Promise<PhaseReport[]>;
