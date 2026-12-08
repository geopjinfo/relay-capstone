export declare const FULL_SHA: RegExp;
export declare const REPOSITORY: RegExp;
export declare const CHANGE_BRANCH: string;
export declare function pinActions(yaml: string, sha: string): string;
export declare function relayConfig(repository: string): string;
export interface DemoNode {
  readonly id: string;
  readonly params?: Record<string, unknown>;
  readonly [key: string]: unknown;
}
export interface DemoDefinition {
  readonly description: string;
  readonly nodes: readonly DemoNode[];
  readonly [key: string]: unknown;
}
export declare function raiseLimit<T extends DemoDefinition>(definition: T): T;
export declare const MEDIUM_CASE: {
  trigger: { body: { amount_usd: number; employee_email: string; description: string } };
  expect: { status: string; path: string[]; sends: string[] };
};
