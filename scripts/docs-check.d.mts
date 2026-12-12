export interface TraceabilityRow {
  id: string;
  tests: string;
  evidence: string;
  status: string;
}
export declare const OUTCOMES: readonly string[];
export declare function traceabilityRows(text: string): TraceabilityRow[];
export declare function checkTraceability(root: string): string[];
export declare function unreleased(changelog: string): string;
export declare function checkChangelog(root: string, base: string): string[];
export declare function vettedToday(now?: Date): string;
export declare function checkVetted(root: string, base: string, today?: string): string[];
export declare function summarize(results: Record<string, readonly string[]>): {
  lines: string[];
  failed: boolean;
};
export declare function anchorsOf(markdown: string): Set<string>;
export declare function checkLinks(root: string, files: readonly string[]): string[];
export declare function checkLimitations(readme: string, traceability: string): string[];
export declare function docsCheck(
  root: string,
  base: string | null,
): Record<'traceability' | 'changelog' | 'vetted' | 'links' | 'limitations', string[]>;
