import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function withUrls(...urls: unknown[]): WorkflowDefinition {
  const nodes = urls.map((url, i) => ({
    id: `h${String(i)}`,
    type: 'http_request',
    params: { method: 'GET', url },
    next: i + 1 < urls.length ? `h${String(i + 1)}` : null,
  }));
  const result = parseDefinition({
    id: 'wf_lint',
    name: 'Lint',
    trigger: { type: 'manual' },
    entry: 'h0',
    limits: { max_steps: 10 },
    nodes,
  });
  if (!result.ok) throw new Error(`fixture does not parse: ${JSON.stringify(result.issues)}`);
  return result.definition;
}

const flagged = (url: string) => lintDefinition(withUrls(url)).map((f) => f.code);

describe('lint (REQ-573, D-382)', () => {
  it('REQ-573: a template in the scheme, userinfo, host or port of an http_request url is flagged', () => {
    for (const url of [
      '{{trigger.body.base}}/orders',
      '{{trigger.body.scheme}}://api.example.test/orders',
      'https://{{trigger.body.host}}/orders',
      'https://api.{{trigger.body.tenant}}.example.test/orders',
      'https://{{trigger.body.user}}@api.example.test/orders',
      'https://api.example.test:{{trigger.body.port}}/orders',
      // Right where the host ends, a value like `@evil.test` or `.evil.test` moves the host.
      'https://api.example.test{{trigger.body.suffix}}',
      'HTTPS://{{trigger.body.host}}/orders',
      '{{trigger.body.url}}',
      'https://[::1]:{{trigger.body.port}}/x',
      'https://api.example.test\\{{trigger.body.x}}',
    ]) {
      expect(flagged(url), url).toEqual(['templated_url_origin']);
    }
  });

  it('REQ-573: a literal origin with templates only in the path, query or fragment is not flagged', () => {
    for (const url of [
      'https://api.example.test/orders/{{trigger.body.order_id}}',
      'https://api.example.test?q={{trigger.body.q}}',
      'https://api.example.test#{{trigger.body.anchor}}',
      'https://[::1]/{{trigger.body.x}}',
      'http://localhost:9210/orders/ord_2001',
      'not a url at all',
    ]) {
      expect(flagged(url), url).toEqual([]);
    }
  });

  it('REQ-573: a finding names its node and the url path', () => {
    const def = withUrls('https://api.example.test/ok', 'https://{{trigger.body.host}}/x');
    const found = lintDefinition(def);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      code: 'templated_url_origin',
      path: 'nodes.1.params.url',
      nodeId: 'h1',
    });
    expect(found[0]?.message).toContain('write the scheme and host literally');
  });

  it('REQ-573: lint never changes what publish answers, and the seeds have no findings', () => {
    const def = withUrls('https://{{trigger.body.host}}/x');
    // Publish is structural (REQ-312): a publishable definition stays valid with the same warnings.
    const published = validateDefinition(def, catalog);
    expect(published.ok).toBe(true);
    expect(lintDefinition(def)).toHaveLength(1);
    expect(JSON.stringify(published)).not.toContain('templated_url_origin');
    for (const seed of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(lintDefinition(seed), seed.id).toEqual([]);
    }
  });
});
