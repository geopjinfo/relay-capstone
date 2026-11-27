type Outcome = { kind: 'succeeded' } | { kind: 'failed' };
export function label(o: Outcome): string {
  switch (o.kind) {
    case 'succeeded':
      return 'ok';
    case 'failed':
      return 'failed';
  }
}
