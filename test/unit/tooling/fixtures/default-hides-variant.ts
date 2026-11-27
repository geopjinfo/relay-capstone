type Outcome = { kind: 'succeeded' } | { kind: 'failed' } | { kind: 'waiting' };
export function label(o: Outcome): string {
  switch (o.kind) {
    case 'succeeded':
      return 'ok';
    default:
      return 'other';
  }
}
