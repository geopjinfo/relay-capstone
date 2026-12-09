export type PressOutcome = 'killed' | 'retry' | 'fail';
export declare function pressOutcome(status: number, code: string | undefined): PressOutcome;
export declare function waitAfter(status: number, retryAfter: string | null): number;
export declare function verdict(input: {
  status: string;
  kills: number;
  wanted: number;
  before: { readonly duplicates?: unknown } | null;
  after: { readonly duplicates?: unknown } | null;
  fresh?: boolean;
  steady?: boolean;
}): { pass: boolean; reasons: string[] };
export declare function settled(
  previous: Readonly<Record<string, unknown>> | null,
  current: Readonly<Record<string, unknown>> | null,
): boolean;
export declare function edgeUrl(edge: string, path: string): URL;
