import { createHash } from 'node:crypto';
import {
  REDACTED,
  TemplateManifest,
  WORKSPACE_TEMPLATE_BYTES,
  WORKSPACE_TEMPLATE_SAMPLES_MAX,
  WORKSPACE_TEMPLATES_MAX,
  flagsNeeded,
  isSendNode,
  type TemplateChange,
} from '@relay/contract';
import type {
  AuditRepository,
  SampleRepository,
  UnitOfWork,
  WorkflowRepository,
  WorkspaceTemplateRepository,
  WorkspaceTemplateRow,
} from '@relay/db';
import { anonymise, stringsIn } from '../lib/anonymise.js';
import type { AuditSource } from '../lib/audit-source.js';
import { canonicalJson } from '../lib/canonical-json.js';
import { redactDefinition } from '../lib/redact.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { SandboxService } from './sandbox-service.js';

export interface WorkspaceTemplateRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly samples: Pick<SampleRepository, 'list' | 'get'>;
  readonly workspaceTemplates: WorkspaceTemplateRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface PreviewView {
  readonly manifest: TemplateManifest;
  readonly changes: readonly TemplateChange[];
  readonly leftOut: readonly { readonly sample: string; readonly reason: string }[];
  readonly previewSha256: string;
}

/** A saved template as the list shows it; its manifest is read only by `get`. */
export type WorkspaceTemplateSummaryView = WorkspaceTemplateRow;

export interface WorkspaceTemplateView extends Omit<WorkspaceTemplateRow, 'manifest'> {
  readonly manifest: TemplateManifest;
}

/** Save a workflow as a workspace template (REQ-345): preview, confirm by hash, list, delete. */
export interface WorkspaceTemplateService {
  preview(
    workflowId: string,
    req: { readonly templateId: string; readonly name?: string },
    log: Logger,
  ): Promise<Result<PreviewView>>;
  save(
    req: {
      readonly workflowId: string;
      readonly templateId: string;
      readonly name?: string;
      readonly previewSha256: string;
    },
    actor: string,
    source: AuditSource,
    log: Logger,
  ): Promise<Result<WorkspaceTemplateView>>;
  list(): Promise<Result<readonly WorkspaceTemplateRow[]>>;
  get(id: string): Promise<Result<WorkspaceTemplateView>>;
  /** Every saved manifest, for the template gallery (REQ-345 part two). */
  manifests(): Promise<Result<readonly TemplateManifest[]>>;
  /** One saved manifest, or null: the gallery falls through to it after the checked-in set. */
  manifest(id: string): Promise<Result<TemplateManifest | null>>;
  remove(id: string, source: AuditSource): Promise<Result<null>>;
}

const ENDED = new Set(['succeeded', 'failed', 'cancelled']);

const escapeToken = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1');

/** Pointers of every string holding a redaction marker under `value`; a loop, so depth can't overflow. */
function markers(value: unknown): string[] {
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

// Wider than the read path's credential-header rule (REQ-045): a template leaves its workspace,
// so any header or query parameter whose name looks like a credential is stripped too.
const SECRETISH = /auth|token|key|secret|passw|session|cookie|signature|credential|^sig$/i;
const QUERY_PARAM = /([?&])([^=&#]+)=([^&#]*)/g;
// Credentials written into the URL itself: scheme://user:pass@host.
const USERINFO = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i;
// Params whose keys name what is sent: headers (http_request, agent tools), and a
// call_operation's header, query and path groups (REQ-494), plus http_request's query.
const NAMED_GROUPS: ReadonlySet<string> = new Set(['headers', 'header', 'query', 'path']);

const isRef = (v: unknown): boolean =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.keys(v).length === 1 &&
  (Object.hasOwn(v, '$secret') || Object.hasOwn(v, '$connection'));

/**
 * The redacted params with refs put back where the read path masked them (a `$secret` ref is a
 * name, not a value), and every credential-looking header or URL also masked. `source` is the
 * same subtree before redaction.
 */
export function scrubParams(
  redacted: unknown,
  source: unknown,
  key: string,
  isHeaderGroup: boolean,
  depth = 0,
): unknown {
  if (depth > 64) return REDACTED;
  if (redacted === REDACTED && isRef(source)) return source;
  if (isRef(redacted)) return redacted;
  if (typeof redacted === 'string') {
    // Only the value goes, so the URL still parses and the sample still runs.
    return key === 'url'
      ? redacted
          .replace(USERINFO, `$1${REDACTED}@`)
          .replace(QUERY_PARAM, (whole, sep: string, name: string) =>
            SECRETISH.test(name) ? `${sep}${name}=${REDACTED}` : whole,
          )
      : redacted;
  }
  if (Array.isArray(redacted)) {
    const src: unknown[] = Array.isArray(source) ? source : [];
    return redacted.map((v, i) => scrubParams(v, src[i], key, false, depth + 1));
  }
  if (typeof redacted === 'object' && redacted !== null) {
    const src: Record<string, unknown> =
      typeof source === 'object' && source !== null && !Array.isArray(source)
        ? Object.fromEntries(Object.entries(source))
        : {};
    return Object.fromEntries(
      Object.entries(redacted).map(([k, v]) => {
        const out = scrubParams(v, src[k], k, NAMED_GROUPS.has(k), depth + 1);
        // A value sent under a credential-looking name goes whole, whatever its type, unless it
        // is a ref, which is a name.
        return [k, isHeaderGroup && SECRETISH.test(k) && !isRef(out) ? REDACTED : out];
      }),
    );
  }
  return redacted;
}

const sha256 = (value: unknown): string =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

/** A stored manifest; one that no longer parses is a bug worth a loud failure. */
function manifestOf(row: WorkspaceTemplateRow): WorkspaceTemplateView {
  const parsed = TemplateManifest.safeParse(row.manifest);
  if (!parsed.success) throw new Error(`workspace template ${row.id} holds an invalid manifest`);
  return { ...row, manifest: parsed.data };
}

export function createWorkspaceTemplateService(deps: {
  readonly uow: UnitOfWork<WorkspaceTemplateRepositories>;
  readonly sandbox: Pick<SandboxService, 'simulate'>;
  /** Checked-in template ids, which a saved template may not reuse. */
  readonly builtInIds: ReadonlySet<string>;
}): WorkspaceTemplateService {
  const { uow } = deps;

  async function build(
    workflowId: string,
    req: { readonly templateId: string; readonly name?: string },
    log: Logger,
  ): Promise<Result<PreviewView>> {
    const read = await uow.transaction(async (repos) => {
      const wf = await repos.workflows.get(workflowId);
      if (wf === null) return fail('not_found', `Workflow ${workflowId} not found`);
      const listed = (await repos.samples.list(workflowId))
        .filter((s) => s.kind === 'trigger')
        .slice(0, WORKSPACE_TEMPLATE_SAMPLES_MAX);
      const data: unknown[] = [];
      for (const s of listed) {
        const row = await repos.samples.get(workflowId, s.id);
        if (row !== null) data.push(row.data);
      }
      return ok({ definition: wf.definition, data });
    });
    if (!read.ok) return read;
    const source = read.value.definition;
    const redacted = redactDefinition(source);
    const definition = {
      ...redacted,
      id: req.templateId,
      name: req.name ?? redacted.name,
      nodes: redacted.nodes.map((n, i) => {
        if (n.params === undefined) return n;
        const params = scrubParams(n.params, source.nodes[i]?.params, 'params', false);
        return typeof params === 'object' && params !== null && !Array.isArray(params)
          ? { ...n, params: Object.fromEntries(Object.entries(params)) }
          : n;
      }),
    };
    const changes: TemplateChange[] = markers(definition).map((pointer) => ({
      kind: 'secret_stripped',
      sample: null,
      pointer,
    }));
    // Whoever uses the template fills each stripped value in.
    const fields = markers(definition).map((pointer) => ({
      label: pointer === '/trigger/secret' ? 'Webhook secret' : `Value for ${pointer}`,
      pointer,
    }));
    // From the stripped definition, so a secret it held can't shield the same string in a sample.
    const keep = stringsIn(definition);
    keep.delete(REDACTED);
    const sending = new Set(definition.nodes.filter((n) => isSendNode(n)).map((n) => n.id));
    const samples: TemplateManifest['samples'] = [];
    const leftOut: { sample: string; reason: string }[] = [];
    for (const [i, data] of read.value.data.entries()) {
      // The sample's own name may be someone's; the template gets a plain one.
      const name = `Sample ${String(i + 1)}`;
      let anon;
      try {
        anon = anonymise(data, keep);
      } catch {
        leftOut.push({ sample: name, reason: 'nests too deep' });
        continue;
      }
      const body = anon.value;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        leftOut.push({ sample: name, reason: 'is not an object' });
        continue;
      }
      const fixtures = { trigger: { body: Object.fromEntries(Object.entries(body)) } };
      const ran = await deps.sandbox.simulate({ ...fixtures, definition }, log);
      // A busy or failing simulator is not a property of the sample: say so instead of leaving it
      // out, or the preview and the save could disagree.
      if (!ran.ok) return ran;
      const end = ran.value.at(-1);
      if (end?.type === 'end' && end.error?.code === 'internal_error') {
        return fail('internal_error', `The simulation of ${name} stopped on an unexpected error`);
      }
      if (end?.type !== 'end' || !ENDED.has(end.status)) {
        leftOut.push({
          sample: name,
          reason: `the simulation ended ${end?.type === 'end' ? end.status : 'early'}`,
        });
        continue;
      }
      const sends = ran.value.flatMap((e) =>
        e.type === 'step' &&
        (e.status === 'succeeded' || e.status === 'failed') &&
        sending.has(e.node_id)
          ? [e.node_id]
          : [],
      );
      samples.push({
        name,
        fixtures,
        expected_status:
          end.status === 'succeeded'
            ? 'succeeded'
            : end.status === 'failed'
              ? 'failed'
              : 'cancelled',
        sends,
      });
      for (const pointer of anon.pointers) {
        changes.push({
          kind: 'sample_anonymised',
          sample: name,
          pointer: `/trigger/body${pointer}`,
        });
      }
    }
    if (samples.length === 0) {
      return fail(
        'template_needs_sample',
        `Workflow ${workflowId} has no trigger sample the simulator can run; save one first`,
      );
    }
    const requires = [...new Set(flagsNeeded(definition).map((f) => f.flag))];
    const candidate = {
      id: req.templateId,
      definition,
      fields,
      samples,
      ...(requires.length === 0 ? {} : { requires }),
    };
    const parsed = TemplateManifest.safeParse(candidate);
    if (!parsed.success) {
      return fail(
        'invalid_request',
        `Workflow ${workflowId} can't be a template as it stands`,
        parsed.error.issues.map((i) => ({
          code: 'invalid_request',
          path: `manifest.${i.path.join('.')}`,
          message: i.message,
        })),
      );
    }
    if (Buffer.byteLength(JSON.stringify(parsed.data)) > WORKSPACE_TEMPLATE_BYTES) {
      return fail(
        'payload_too_large',
        `The template would be over ${String(WORKSPACE_TEMPLATE_BYTES)} bytes`,
      );
    }
    return ok({
      manifest: parsed.data,
      changes,
      leftOut,
      previewSha256: sha256(parsed.data),
    });
  }

  return {
    preview: (workflowId, req, log) => build(workflowId, req, log),

    async save(req, actor, source, log) {
      if (deps.builtInIds.has(req.templateId)) {
        return fail('template_exists', `Template ${req.templateId} is a built-in template`);
      }
      const built = await build(
        req.workflowId,
        { templateId: req.templateId, ...(req.name === undefined ? {} : { name: req.name }) },
        log,
      );
      if (!built.ok) return built;
      // What is stored is exactly what the member confirmed, or nothing.
      if (built.value.previewSha256 !== req.previewSha256) {
        return fail(
          'template_preview_stale',
          `Workflow ${req.workflowId} changed since the preview; preview it again`,
        );
      }
      return uow.transaction(async (repos) => {
        const out = await repos.workspaceTemplates.insert(
          {
            id: req.templateId,
            name: built.value.manifest.definition.name,
            manifest: built.value.manifest,
            manifestSha256: built.value.previewSha256,
            sourceWorkflowId: req.workflowId,
            createdBy: actor,
          },
          WORKSPACE_TEMPLATES_MAX,
        );
        if (out.kind === 'exists')
          return fail('template_exists', `Template ${req.templateId} already exists`);
        if (out.kind === 'limit') {
          return fail(
            'template_limit_reached',
            `This workspace keeps ${String(WORKSPACE_TEMPLATES_MAX)} templates; delete one first`,
          );
        }
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'template_saved',
          targetType: 'template',
          targetId: req.templateId,
          summary: {
            after: {
              source_workflow_id: req.workflowId,
              samples: built.value.manifest.samples.length,
              secrets_stripped: built.value.changes.filter((c) => c.kind === 'secret_stripped')
                .length,
            },
          },
        });
        log.info({ template_id: req.templateId, workflow_id: req.workflowId }, 'template saved');
        return ok(manifestOf(out.template));
      });
    },

    list: () => uow.transaction(async (repos) => ok(await repos.workspaceTemplates.list())),

    get: (id) =>
      uow.transaction(async (repos) => {
        const row = await repos.workspaceTemplates.get(id);
        return row === null ? fail('not_found', `Template ${id} not found`) : ok(manifestOf(row));
      }),

    manifests: () =>
      uow.transaction(async (repos) =>
        ok((await repos.workspaceTemplates.list()).map((row) => manifestOf(row).manifest)),
      ),

    manifest: (id) =>
      uow.transaction(async (repos) => {
        const row = await repos.workspaceTemplates.get(id);
        return ok(row === null ? null : manifestOf(row).manifest);
      }),

    remove: (id, source) =>
      uow.transaction(async (repos) => {
        if (!(await repos.workspaceTemplates.delete(id)))
          return fail('not_found', `Template ${id} not found`);
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'template_deleted',
          targetType: 'template',
          targetId: id,
          summary: {},
        });
        return ok(null);
      }),
  };
}
