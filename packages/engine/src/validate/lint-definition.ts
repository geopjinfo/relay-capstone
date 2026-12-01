import type { WorkflowDefinition } from '../definition/definition.js';
import { literalOrigin } from '../secrets/secret-ref.js';

/**
 * Lint codes (REQ-573, D-382). Lint is advice for an author: publish never runs it, so a finding
 * never blocks a publish or changes what publish answers (REQ-312).
 */
export type LintCode = 'templated_url_origin';

export interface LintFinding {
  readonly code: LintCode;
  /** Dotted path into the definition: `nodes.2.params.url`. */
  readonly path: string;
  readonly nodeId: string;
  readonly message: string;
}

const TEMPLATE = '{{';

/**
 * Lints a definition that already parses; same input in every profile, same findings. A template
 * that builds an `http_request` URL's scheme, userinfo, host or port is sent as is (D-059), so
 * whoever controls the value chooses where the request goes; publish allows it, lint says so.
 */
export function lintDefinition(def: WorkflowDefinition): readonly LintFinding[] {
  const out: LintFinding[] = [];
  def.nodes.forEach((node, index) => {
    if (node.type !== 'http_request') return;
    const url = node.params?.['url'];
    if (typeof url !== 'string' || !url.includes(TEMPLATE)) return;
    // The same test a secret-bearing step must pass (D-311): a literal http(s) scheme and host,
    // with any template only once the path, query or fragment has started.
    if (literalOrigin(url) !== null) return;
    out.push({
      code: 'templated_url_origin',
      path: `nodes.${String(index)}.params.url`,
      nodeId: node.id,
      message:
        'the scheme and host of this url are not literal: a template that builds the scheme, userinfo, host or port, or starts right where the host ends, is sent unencoded and decides where the request goes; write the scheme and host literally and template only the path, query or fragment',
    });
  });
  return out;
}
