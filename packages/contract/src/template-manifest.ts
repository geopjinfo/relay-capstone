import { z } from 'zod';
import { CREDENTIAL_HEADER, REDACTED } from './common.js';
import { FLAG_NAMES } from './flags.js';
import { SimulateRequest } from './sandbox.js';
import { RedactedDefinition } from './workflows.js';

const TemplateField = z.strictObject({
  label: z.string().trim().min(1),
  pointer: z.string(),
});

const TemplateSample = z.strictObject({
  name: z.string().trim().min(1),
  fixtures: SimulateRequest.omit({ definition: true, stop_after: true }),
  expected_status: z.enum(['succeeded', 'failed', 'cancelled']),
});

/**
 * A showcase template (REQ-507): the gallery and the landing page lead with these, in rank
 * order, each with a one-paragraph story.
 */
const TemplateShowcase = z.strictObject({
  rank: z.int().min(1).max(3),
  story: z.string().trim().min(1).max(600),
});

const SECRET_REF = z.strictObject({ $secret: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/) });
const isSecretRef = (value: unknown): boolean => SECRET_REF.safeParse(value).success;

function holdsSecretRef(value: unknown): boolean {
  if (isSecretRef(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  return Object.values(value).some(holdsSecretRef);
}

/**
 * The flags a deployment must turn on before a template's definition simulates or publishes
 * (REQ-507): a guards block needs the input guard, a `$secret` reference the secrets store.
 * The template test validates each template with only these on, so a missing one fails it.
 */
export function templateNeedsFlags(definition: {
  readonly guards?: unknown;
  readonly nodes: readonly { readonly params?: unknown }[];
}): string[] {
  return [
    ...(definition.guards === undefined ? [] : ['RELAY_AI_INPUT_GUARD']),
    ...(definition.nodes.some((n) => holdsSecretRef(n.params)) ? ['RELAY_SECRETS'] : []),
  ];
}

function resolvesEditableField(definition: unknown, pointer: string): boolean {
  if (!pointer.startsWith('/') || /~(?![01])/.test(pointer)) return false;
  const tokens = pointer
    .slice(1)
    .split('/')
    .map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
  const [root, , property] = tokens;
  const inTriggerOrLimits = (root === 'trigger' || root === 'limits') && tokens.length >= 2;
  const inParams = root === 'nodes' && property === 'params' && tokens.length >= 4;
  if (!inTriggerOrLimits && !inParams) return false;

  let target = definition;
  for (const token of tokens) {
    if (typeof target !== 'object' || target === null || !Object.hasOwn(target, token))
      return false;
    if (Array.isArray(target) && !/^(0|[1-9][0-9]*)$/.test(token)) return false;
    target = Reflect.get(target, token);
  }
  return target !== undefined;
}

/** A checked-in workflow template. Pointers are relative to its definition. */
export const TemplateManifest = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/),
    definition: RedactedDefinition,
    fields: z.array(TemplateField),
    samples: z.array(TemplateSample).min(1),
    showcase: TemplateShowcase.optional(),
    /**
     * Flags the template's definition needs to publish, so a gallery can hide what this install
     * can't run (REQ-469 part two). Absent: it publishes with every flag off.
     */
    requires: z.array(z.enum(FLAG_NAMES)).min(1).optional(),
  })
  .superRefine(({ definition, fields, requires = [] }, ctx) => {
    const needs = (flag: (typeof FLAG_NAMES)[number], why: string) => {
      if (!requires.includes(flag)) {
        ctx.addIssue({ code: 'custom', path: ['requires'], message: `${why} needs ${flag}` });
      }
    };
    if (definition.trigger.signing_secret !== undefined) needs('RELAY_SECRETS', 'signing_secret');
    // Publish checks dedupe whenever it is set, false included.
    if (definition.trigger.dedupe !== undefined) needs('RELAY_TRIGGER_IDEMPOTENCY', 'dedupe');
    for (const [index, { params }] of definition.nodes.entries()) {
      const headers = params?.['headers'];
      if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) continue;
      const entries: [string, unknown][] = Object.entries(headers);
      for (const [name, value] of entries) {
        if (CREDENTIAL_HEADER.test(name) && value !== REDACTED && !isSecretRef(value)) {
          ctx.addIssue({
            code: 'custom',
            path: ['definition', 'nodes', index, 'params', 'headers', name],
            message: 'credential headers must use the redaction marker or a $secret reference',
          });
        }
      }
    }
    for (const [index, { pointer }] of fields.entries()) {
      if (!resolvesEditableField(definition, pointer)) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields', index, 'pointer'],
          message: 'must point to an existing field under trigger, limits or node params',
        });
      }
    }
  });
export type TemplateManifest = z.infer<typeof TemplateManifest>;
