import { describe, expect, it } from 'vitest';
import { declaredFeatures } from '../../src/compose.js';

describe('declared features (REQ-223b, REQ-623)', () => {
  it('REQ-623: a worker declares ext_nodes exactly when it loaded the extension catalog', () => {
    expect(declaredFeatures({ secrets: false, extension: false })).toEqual([]);
    expect(declaredFeatures({ secrets: false, extension: true })).toEqual(['ext_nodes']);
    expect(declaredFeatures({ secrets: true, extension: false })).toEqual(['secret_refs']);
    expect(declaredFeatures({ secrets: true, extension: true })).toEqual([
      'secret_refs',
      'ext_nodes',
    ]);
  });
});
