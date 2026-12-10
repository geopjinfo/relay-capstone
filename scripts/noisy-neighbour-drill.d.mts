import type { DrillOptions, PhaseReport } from './noisy-neighbour-plan.mjs';

export declare function runDrill(
  options: DrillOptions,
  databaseUrl: string,
  settings?: { readonly worldPort?: number; readonly log?: (line: string) => void },
): Promise<PhaseReport[]>;

export interface DrillQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export declare function checkRunsSucceeded(
  db: DrillQueryable,
  workflowIds: readonly string[],
): Promise<void>;

export declare function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps?: {
    readonly drill?: typeof runDrill;
    readonly out?: (line: string) => void;
    readonly err?: (line: string) => void;
  },
): Promise<number>;
