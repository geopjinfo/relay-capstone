import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// pool.end() resolves before its sockets close, so a test database's DROP ... WITH (FORCE) can
// kill one mid-close. With no 'error' listener that 57P01 is an uncaught exception, which fails
// whichever file Vitest happens to be running (D-1551).
// Test files and the support stacks they start (D-1553).
const testFiles = globSync(
  ['{apps,packages,examples}/**/test/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
  { exclude: (path) => path.includes('node_modules') },
);

describe('test database pools', () => {
  it('finds the test files', () => {
    expect(testFiles.length).toBeGreaterThan(100);
  });

  it('every pg.Pool a test file or test support module opens listens for errors', () => {
    const missing = testFiles.filter((file) => {
      const source = readFileSync(file, 'utf8');
      return /new pg\.Pool\(/.test(source) && !/\.on\(\s*'error'/.test(source);
    });
    expect(missing).toEqual([]);
  });
});
