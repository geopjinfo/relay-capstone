export interface PlanReq {
  id: string;
  title: string;
  pri: string;
  size: string;
  gr: boolean;
  deps: string;
}
export interface PlanGate {
  id: string;
  title: string;
  reqs: PlanReq[];
}
export interface BoardIssue {
  kind: 'gate' | 'req';
  gate: string;
  id?: string;
  title: string;
  labels: string[];
  body: string;
  state?: 'open' | 'closed';
}
export declare function parsePlan(markdown: string): PlanGate[];
export declare function finishedIds(traceability: string): Set<string>;
export declare function shortTitle(text: string): string;
export declare function boardIssues(
  gates: PlanGate[],
  done: Set<string>,
  gateId?: string | null,
): BoardIssue[];
