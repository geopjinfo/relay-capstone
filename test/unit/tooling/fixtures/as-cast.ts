interface Run {
  readonly id: string;
}
export function toRun(value: unknown): Run {
  return value as Run;
}
