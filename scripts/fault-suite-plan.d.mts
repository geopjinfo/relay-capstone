export interface Scenario {
  readonly id: string;
  readonly fault: string;
  readonly holdMs: number | null;
  readonly skewMs?: number;
  readonly boundMs: number;
  readonly expect: 'succeeded' | 'terminal';
  readonly maxReclaims: number | null;
  readonly evidence: string;
}

interface RunRow {
  readonly run_id: string;
  readonly status: string;
  readonly error_code: string | null;
  readonly reclaim_count: number;
}

interface LedgerEntry {
  readonly idempotency_key: string | null;
  readonly replayed: boolean;
  readonly status: number;
}

export interface Observation {
  readonly runs: readonly RunRow[];
  readonly ledger: readonly LedgerEntry[];
  readonly recoveryMs: number;
  readonly faultObserved: boolean;
}

export declare const SCENARIOS: readonly Scenario[];
export declare function selectScenarios(only: string | undefined): readonly Scenario[];
export declare function evaluate(scenario: Scenario, observation: Observation): string[];
export declare function resultLine(
  scenario: Scenario,
  observation: Observation,
  failures: readonly string[],
): string;
