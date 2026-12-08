export type PressOutcome = 'killed' | 'retry' | 'fail';
export declare function pressOutcome(status: number, code: string | undefined): PressOutcome;
export declare function waitAfter(status: number, retryAfter: string | null): number;
export declare function verdict(input: {
  status: string;
  kills: number;
  wanted: number;
  before: { readonly duplicates?: unknown } | null;
  after: { readonly duplicates?: unknown } | null;
}): { pass: boolean; reasons: string[] };
