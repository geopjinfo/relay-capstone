export interface HistoryTemplate {
  id: string;
  workflow_id: string;
  status: string;
  duration_ms: number;
}
export interface HistoryCopy {
  template: string;
  id: string;
  created_at: string;
  started_at: string;
  finished_at: string;
}
export declare function rng(seed: number): () => number;
export declare function runId(random: () => number): string;
export declare function planHistory(options: {
  templates: readonly HistoryTemplate[];
  now: number;
  days?: number;
  count?: number;
  seed?: number;
}): HistoryCopy[];
