import { randomBytes } from 'node:crypto';
import {
  REDACTED,
  TemplateWebhookSecret,
  WorkflowDefinition,
  type FlagName,
  type TemplateInstantiateRequest,
  type TemplateManifest,
  type TemplateListQuery,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { renderThumbnail } from '../lib/template-thumbnail.js';
import type { StoredTemplate, TemplateStore } from '../lib/template-store.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';
import type { SandboxService } from './sandbox-service.js';
import type { AfterCreate, WorkflowService, WorkflowView } from './workflow-service.js';

/** How many `_n` suffixes instantiate tries before it gives up on a taken id. */
const MAX_SUFFIX = 50;

export interface InstantiatedView {
  readonly workflow: WorkflowView;
  /** Set only when Relay chose the webhook secret, so the caller sees it once. */
  readonly webhookSecret: string | null;
}

/** A template as the gallery serves it: checked in with the deploy, or saved in this workspace. */
export interface ServedTemplate extends StoredTemplate {
  readonly source: 'relay' | 'workspace';
}

/** The workspace's own saved templates (REQ-345), read in the caller's workspace. */
export interface WorkspaceTemplateLookup {
  manifests(): Promise<Result<readonly TemplateManifest[]>>;
  manifest(id: string): Promise<Result<TemplateManifest | null>>;
}

/** Workflow templates (REQ-341): read the checked-in set, simulate a sample, make a draft. */
export interface TemplateService {
  list(query: TemplateListQuery): Promise<Result<readonly ServedTemplate[]>>;
  get(id: string): Promise<Result<ServedTemplate>>;
  simulate(id: string, sample: string, log: Logger): ReturnType<SandboxService['simulate']>;
  instantiate(
    id: string,
    req: TemplateInstantiateRequest,
    log: Logger,
    source: AuditSource,
    afterCreate?: AfterCreate,
  ): Promise<Result<InstantiatedView>>;
}

const notFound = (id: string): Result<never> => fail('not_found', `Template ${id} not found`);

function matches(t: StoredTemplate, query: TemplateListQuery): boolean {
  const { definition } = t.manifest;
  if (query.trigger !== undefined && definition.trigger.type !== query.trigger) return false;
  if (query.uses !== undefined && !definition.nodes.some((n) => n.type === query.uses))
    return false;
  if (query.q === undefined) return true;
  const needle = query.q.toLowerCase();
  // A showcase card shows its story, so the search reads it too (REQ-507).
  return [definition.name, definition.description ?? '', t.manifest.showcase?.story ?? ''].some(
    (s) => s.toLowerCase().includes(needle),
  );
}

function tokensOf(pointer: string): string[] {
  return pointer
    .slice(1)
    .split('/')
    .map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** Sets a value the manifest already proved exists, on a copy the caller owns. */
function setAt(target: unknown, pointer: string, value: unknown): void {
  const tokens = tokensOf(pointer);
  const last = tokens.pop();
  let at = target;
  for (const token of tokens) at = Reflect.get(Object(at), token);
  if (last !== undefined) Reflect.set(Object(at), last, value);
}

const escapeToken = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

/**
 * Every pointer under `value` whose string holds the redaction marker. A loop, so deep caller
 * values can't overflow the stack. Holds, not equals: a workspace template masks only the
 * credential part of a URL (REQ-345), and that field is filled by sending the whole new string.
 */
function placeholders(value: unknown): string[] {
  const found: string[] = [];
  const stack: [unknown, string][] = [[value, '']];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [at, path] = next;
    if (typeof at === 'string' && at.includes(REDACTED)) found.push(path);
    else if (typeof at === 'object' && at !== null) {
      for (const [key, child] of Object.entries(at))
        stack.push([child, `${path}/${escapeToken(key)}`]);
    }
  }
  return found.sort();
}

/** The webhook secret field: a value there is held to webhook_secret's length rule. */
const SECRET_POINTER = '/trigger/secret';

type Built = { definition: WorkflowDefinition; webhookSecret: string | null };

/** The template's definition with the caller's values, a webhook secret and the new name. */
export function buildDraft(
  t: StoredTemplate,
  req: TemplateInstantiateRequest,
  newSecret: () => string,
): Result<Built> {
  const draft: unknown = structuredClone(t.manifest.definition);
  const editable = new Set(t.manifest.fields.map((f) => f.pointer));
  const { [SECRET_POINTER]: secretValue, ...values } = req.values ?? {};
  const secretPath = `body.values.${SECRET_POINTER}`;
  if (secretValue !== undefined) {
    const refused = (message: string) =>
      fail('invalid_request', `Template ${t.manifest.id} can't take that webhook secret`, [
        { code: 'invalid_request', path: secretPath, message },
      ]);
    if (!editable.has(SECRET_POINTER)) return refused('must be one of the template fields');
    if (req.webhook_secret !== undefined) return refused('set it once, here or in webhook_secret');
    if (!TemplateWebhookSecret.safeParse(secretValue).success) {
      return refused('must be a string of 16 to 256 characters');
    }
  }
  const chosenSecret =
    req.webhook_secret ?? (typeof secretValue === 'string' ? secretValue : undefined);
  for (const [pointer, value] of Object.entries(values)) {
    if (!editable.has(pointer)) {
      return fail('invalid_request', `Template ${t.manifest.id} has no field at ${pointer}`, [
        {
          code: 'invalid_request',
          path: `body.values.${pointer}`,
          message: 'must be one of the template fields',
        },
      ]);
    }
    setAt(draft, pointer, value);
  }
  const trigger: unknown = Reflect.get(Object(draft), 'trigger');
  const webhook = Reflect.get(Object(trigger), 'type') === 'webhook';
  if (chosenSecret !== undefined && !webhook) {
    return fail('invalid_request', `Template ${t.manifest.id} has no webhook trigger`, [
      { code: 'invalid_request', path: 'body.webhook_secret', message: 'needs a webhook trigger' },
    ]);
  }
  let webhookSecret: string | null = null;
  if (
    webhook &&
    (chosenSecret !== undefined || Reflect.get(Object(trigger), 'secret') === REDACTED)
  ) {
    webhookSecret = chosenSecret === undefined ? newSecret() : null;
    Reflect.set(Object(trigger), 'secret', chosenSecret ?? webhookSecret);
  }
  if (req.name !== undefined) Reflect.set(Object(draft), 'name', req.name);
  const left = placeholders(draft);
  if (left.length > 0) {
    return fail(
      'invalid_request',
      `Template ${t.manifest.id} still holds placeholders: set them in values`,
      left.map((p) => ({
        code: 'invalid_request',
        path: `body.values.${p}`,
        message: 'needs a value',
      })),
    );
  }
  const parsed = WorkflowDefinition.safeParse(draft);
  if (!parsed.success) {
    return fail(
      'invalid_request',
      `The values don't fit template ${t.manifest.id}`,
      parsed.error.issues.map((i) => ({
        code: 'invalid_request',
        path: `body.values./${i.path.map((k) => escapeToken(String(k))).join('/')}`,
        message: i.message,
      })),
    );
  }
  return ok({ definition: parsed.data, webhookSecret });
}

export function createTemplateService(deps: {
  readonly store: TemplateStore;
  readonly sandbox: SandboxService;
  readonly workflows: Pick<WorkflowService, 'create'>;
  /**
   * Whether a flag is on in this deployment. A template whose `requires` names a flag that is off
   * is neither listed nor served, so nobody picks one that publish would refuse (D-1581).
   */
  readonly flagOn: (name: FlagName) => boolean;
  /** Set with RELAY_WORKSPACE_TEMPLATES (REQ-345); absent, the gallery is the checked-in set. */
  readonly workspace?: WorkspaceTemplateLookup;
  /** Injected so tests can pin it; 32 random bytes otherwise. */
  readonly newSecret?: () => string;
}): TemplateService {
  const newSecret = deps.newSecret ?? (() => randomBytes(32).toString('base64url'));
  const usable = (m: TemplateManifest): boolean => (m.requires ?? []).every(deps.flagOn);
  // Drawn only when read: the list never sends thumbnails, so it shouldn't build up to 100 SVGs.
  const saved = (manifest: TemplateManifest): ServedTemplate => ({
    manifest,
    get thumbnail() {
      return renderThumbnail(manifest);
    },
    source: 'workspace',
  });
  // A checked-in id always wins: save refuses one, and a later deploy that adds the same id
  // hides the saved copy rather than serving two templates under one id.
  const find = async (id: string): Promise<Result<ServedTemplate | undefined>> => {
    const t = deps.store.get(id);
    if (t !== undefined) return ok(usable(t.manifest) ? { ...t, source: 'relay' } : undefined);
    if (deps.workspace === undefined) return ok(undefined);
    const read = await deps.workspace.manifest(id);
    if (!read.ok) return read;
    return ok(read.value !== null && usable(read.value) ? saved(read.value) : undefined);
  };
  const get = async (id: string): Promise<Result<ServedTemplate>> => {
    const t = await find(id);
    if (!t.ok) return t;
    return t.value === undefined ? notFound(id) : ok(t.value);
  };
  return {
    async list(query) {
      const shipped = deps.store
        .list()
        .filter((t) => usable(t.manifest))
        .map((t): ServedTemplate => ({ ...t, source: 'relay' }));
      if (deps.workspace === undefined) return ok(shipped.filter((t) => matches(t, query)));
      const read = await deps.workspace.manifests();
      if (!read.ok) return read;
      const mine = read.value
        .filter((m) => deps.store.get(m.id) === undefined && usable(m))
        .map(saved)
        .sort((a, b) =>
          a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0,
        );
      return ok([...shipped, ...mine].filter((t) => matches(t, query)));
    },
    get,
    async simulate(id, sample, log) {
      const found = await get(id);
      if (!found.ok) return found;
      const t = found.value;
      const chosen = t.manifest.samples.find((s) => s.name === sample);
      if (chosen === undefined)
        return fail('not_found', `Template ${id} has no sample named ${sample}`);
      return deps.sandbox.simulate({ ...chosen.fixtures, definition: t.manifest.definition }, log);
    },
    async instantiate(id, req, log, source, afterCreate) {
      const found = await get(id);
      if (!found.ok) return found;
      const built = buildDraft(found.value, req, newSecret);
      if (!built.ok) return built;
      const base = req.id ?? id;
      // A taken id moves on to the next suffix, so two people using one template both get a draft.
      for (let n = 1; n <= MAX_SUFFIX; n++) {
        const wid = n === 1 ? base : `${base}_${String(n)}`;
        const created = await deps.workflows.create(
          { ...built.value.definition, id: wid },
          log,
          source,
          afterCreate,
        );
        if (created.ok)
          return ok({ workflow: created.value, webhookSecret: built.value.webhookSecret });
        if (created.error.code !== 'workflow_already_exists') return created;
      }
      return fail(
        'workflow_already_exists',
        `Workflows ${base} to ${base}_${String(MAX_SUFFIX)} all exist; choose another id`,
      );
    },
  };
}
