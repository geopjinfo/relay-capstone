/** "1 run", "2 runs"; pass the plural when adding an s is wrong. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/**
 * Whole dollars and the six-digit fraction of a micros string. The api sends micros as a
 * decimal string because they pass 2^53, so this splits digits instead of dividing.
 */
export function dollarsFromMicros(micros: string): { whole: string; fraction: string } {
  const digits = micros.replace(/^0+(?=\d)/, '').padStart(7, '0');
  return { whole: digits.slice(0, -6), fraction: digits.slice(-6) };
}
