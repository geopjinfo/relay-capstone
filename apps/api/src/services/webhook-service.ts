import { randomBytes, randomInt } from 'node:crypto';
import {
  AI_DRIFT_EVENT_TYPE,
  AI_ENUM_DRIFT_EVENT_TYPE,
  isMailtoUrl,
  parseTeamsBotUrl,
  SPEND_ANOMALY_EVENT_TYPE,
  SPEND_DIGEST_EVENT_TYPE,
  TEST_EVENT_TYPE,
  WebhookEventType,
  type WebhookTestPayload,
} from '@relay/contract';
import type {
  AuditRepository,
  SecretRepository,
  TeamsConversationRepository,
  UnitOfWork,
  WebhookDeliveryRecord,
  WebhookDeliveryState,
  WebhookEndpointKind,
  WebhookEndpointPatch,
  WebhookEndpointRecord,
  WebhookRepository,
} from '@relay/db';
import { SecretsUnavailableError, type SecretCipher } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceDataKey, type KeyChange } from '../lib/workspace-key.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/** Views controllers see; they never import the db package. */
export type WebhookView = Omit<WebhookEndpointRecord, 'eventTypes' | 'secretCiphertext'> & {
  readonly eventTypes: readonly WebhookEventType[];
};
export type WebhookDeliveryView = WebhookDeliveryRecord;

export interface WebhookRepositories {
  readonly webhooks: WebhookRepository;
  readonly secrets: SecretRepository;
  readonly audit: AuditRepository;
  readonly teamsConversations: Pick<TeamsConversationRepository, 'findInstalled'>;
}

export interface NewWebhookInput {
  readonly kind: WebhookEndpointKind;
  readonly url: string;
  readonly description: string;
  readonly eventTypes: readonly string[];
  readonly workflowId: string | null;
}

export type WebhookChanges = Omit<WebhookEndpointPatch, 'secret'>;

export interface WebhookService {
  /** The endpoint and its signing secret, which is never readable again. */
  create(
    input: NewWebhookInput,
    source: AuditSource,
  ): Promise<Result<{ readonly webhook: WebhookView; readonly secret: string }>>;
  list(): Promise<Result<readonly WebhookView[]>>;
  get(id: string): Promise<Result<WebhookView>>;
  update(id: string, changes: WebhookChanges, source: AuditSource): Promise<Result<WebhookView>>;
  /** A new secret; the old one stops signing at once. */
  rotateSecret(
    id: string,
    source: AuditSource,
  ): Promise<Result<{ readonly webhook: WebhookView; readonly secret: string }>>;
  remove(id: string, source: AuditSource): Promise<Result<null>>;
  deliveries(
    id: string,
    opts: { readonly state?: WebhookDeliveryState; readonly limit: number },
  ): Promise<Result<readonly WebhookDeliveryView[]>>;
  redeliver(
    id: string,
    deliveryId: string,
    source: AuditSource,
  ): Promise<Result<WebhookDeliveryView>>;
  /** Queues a test message the worker sends like any delivery (REQ-440). */
  test(id: string, source: AuditSource): Promise<Result<WebhookDeliveryView>>;
}

/** The AAD names the endpoint and version, so a sealed secret can't be moved to another row. */
export const webhookSecretRef = (workspaceId: string, endpointId: string, version: number) => ({
  workspaceId,
  name: `webhook:${endpointId}`,
  version,
});

/** Endpoints per workspace: each matching event becomes one delivery row per endpoint. */
export const WEBHOOK_ENDPOINT_LIMIT = 20;

/** Standard Webhooks' secret form: `whsec_` and base64 of 32 random bytes. */
const newSecret = (): string => `whsec_${randomBytes(32).toString('base64')}`;
const newEndpointId = (): string => `whk_${randomBytes(12).toString('hex')}`;
const newDeliveryId = (): string => `msg_${randomBytes(12).toString('hex')}`;
/**
 * A test delivery's event id. Transaction id 0 is never assigned, so `0-…` can't be a feed
 * position; milliseconds plus six random digits (19 digits, inside the 20-digit check) keep two
 * quick tests apart. Digests and drift flags use 20 digits under `0-` (D-1888), so never 19.
 */
const testEventId = (nowMs: number): string =>
  `0-${String(nowMs)}${String(randomInt(1_000_000)).padStart(6, '0')}`;

/**
 * Outbound webhook endpoints for the api's workspace (REQ-237, D-339). The signing secret is
 * sealed under the workspace data key the secrets store uses, so a database dump alone can't
 * forge deliveries; it is shown once, on create and on rotation, and never logged.
 */
export function createWebhookService(deps: {
  readonly uow: UnitOfWork<WebhookRepositories>;
  readonly cipher: SecretCipher;
  readonly workspaceId: WorkspaceRef;
  /** RELAY_TEAMS_APPROVALS: `teams_bot` endpoints may be made (REQ-462). */
  readonly teamsBot?: boolean;
  /** RELAY_SPEND_ANOMALIES: endpoints may subscribe to `ai.spend_anomaly` (REQ-598). */
  readonly spendAnomalies?: boolean;
  /** RELAY_AI_DRIFT: endpoints may subscribe to `ai.health_drift` and `ai.enum_drift` (REQ-376). */
  readonly aiDrift?: boolean;
  /** RELAY_AI_INSIGHTS: endpoints may subscribe to `ai.spend_digest` (REQ-599). */
  readonly spendDigests?: boolean;
  readonly now?: () => number;
}): WebhookService {
  const { cipher } = deps;
  // Read when used, so each request acts in its own workspace (REQ-711).
  const ws = (): string => workspaceOf(deps.workspaceId);
  const notFound = (id: string) => fail('not_found', `webhook ${id} not found`);
  const unavailable = () =>
    fail('secrets_unavailable', 'the secrets key service is unavailable; try again later');

  /** Seals a fresh secret for `version` inside the caller's transaction. */
  async function sealNew(
    repos: WebhookRepositories,
    endpointId: string,
    version: number,
  ): Promise<{
    readonly secret: string;
    readonly ciphertext: Buffer;
    readonly keyChange: KeyChange | null;
  }> {
    const { key, keyChange } = await workspaceDataKey(repos.secrets, cipher, ws());
    try {
      const secret = newSecret();
      return {
        secret,
        ciphertext: cipher.seal(key, webhookSecretRef(ws(), endpointId, version), secret),
        keyChange,
      };
    } finally {
      key.fill(0);
    }
  }

  /**
   * A `teams_bot` URL must name a conversation the bot is installed in, at the service URL Teams
   * last gave for it: the worker sends the bot's token there, so no other address is taken.
   */
  async function teamsBotRefusal(
    repos: WebhookRepositories,
    url: string,
  ): Promise<Result<never> | null> {
    if (deps.teamsBot !== true)
      return fail('invalid_request', 'teams_bot endpoints need RELAY_TEAMS_APPROVALS');
    const parts = parseTeamsBotUrl(url);
    if (parts === null)
      return fail('invalid_request', "a teams_bot URL is a conversation's Bot Connector URL");
    const found = await repos.teamsConversations.findInstalled(parts.conversationId);
    if (found?.serviceUrl !== parts.serviceUrl)
      return fail(
        'invalid_request',
        'the Teams bot is not installed in that conversation; add it in Teams first',
      );
    return null;
  }

  /** Without the job that sends an AI event nothing ever would, so subscribing is refused. */
  const anomalyRefusal = (types: readonly string[] | undefined): Result<never> | null => {
    if (deps.spendAnomalies !== true && types?.includes(SPEND_ANOMALY_EVENT_TYPE) === true)
      return fail('invalid_request', `${SPEND_ANOMALY_EVENT_TYPE} needs RELAY_SPEND_ANOMALIES`);
    if (deps.spendDigests !== true && types?.includes(SPEND_DIGEST_EVENT_TYPE) === true)
      return fail('invalid_request', `${SPEND_DIGEST_EVENT_TYPE} needs RELAY_AI_INSIGHTS`);
    if (deps.aiDrift !== true && types?.includes(AI_DRIFT_EVENT_TYPE) === true)
      return fail('invalid_request', `${AI_DRIFT_EVENT_TYPE} needs RELAY_AI_DRIFT`);
    if (deps.aiDrift !== true && types?.includes(AI_ENUM_DRIFT_EVENT_TYPE) === true)
      return fail('invalid_request', `${AI_ENUM_DRIFT_EVENT_TYPE} needs RELAY_AI_DRIFT`);
    return null;
  };

  async function guarded<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SecretsUnavailableError) return unavailable();
      throw err;
    }
  }

  return {
    create: (input, source) =>
      guarded(() =>
        deps.uow.transaction(async (repos) => {
          if (isMaskedUrl(input.url)) return maskedUrl();
          const anomalies = anomalyRefusal(input.eventTypes);
          if (anomalies !== null) return anomalies;
          if (input.kind === 'teams_bot') {
            const refused = await teamsBotRefusal(repos, input.url);
            if (refused !== null) return refused;
          }
          if (input.workflowId !== null && !(await repos.webhooks.workflowExists(input.workflowId)))
            return fail('not_found', `workflow ${input.workflowId} not found`);
          const id = newEndpointId();
          // Sealing locks the workspace key row, so concurrent creates count one at a time.
          const { secret, ciphertext, keyChange } = await sealNew(repos, id, 1);
          if ((await repos.webhooks.count()) >= WEBHOOK_ENDPOINT_LIMIT)
            return fail(
              'webhook_limit_reached',
              `a workspace has at most ${String(WEBHOOK_ENDPOINT_LIMIT)} webhook endpoints`,
            );
          const webhook = await repos.webhooks.create({
            id,
            kind: input.kind,
            url: input.url,
            description: input.description,
            eventTypes: input.eventTypes,
            workflowId: input.workflowId,
            secretCiphertext: ciphertext,
            createdByUserId: source.actorType === 'user' ? source.actorId : null,
          });
          // The URL's origin only: a path or query can carry a receiver's token.
          await recordAudit(repos.audit, source, {
            area: 'webhooks',
            action: 'endpoint_created',
            targetType: 'webhook',
            targetId: id,
            summary: {
              kind: input.kind,
              origin: originOf(input.url),
              event_types: [...input.eventTypes],
              workflow_id: input.workflowId,
              ...(keyChange === null ? {} : { workspace_key: keyChange }),
            },
          });
          return ok({ webhook: toView(webhook), secret });
        }),
      ),
    async list() {
      return deps.uow.transaction(async ({ webhooks }) => ok((await webhooks.list()).map(toView)));
    },
    async get(id) {
      return deps.uow.transaction(async ({ webhooks }) => {
        const found = await webhooks.get(id);
        return found === null ? notFound(id) : ok(toView(found));
      });
    },
    async update(id, changes, source) {
      return deps.uow.transaction(async (repos) => {
        const anomalies = anomalyRefusal(changes.eventTypes);
        if (anomalies !== null) return anomalies;
        if (changes.url !== undefined && isMaskedUrl(changes.url))
          return (await repos.webhooks.get(id)) === null ? notFound(id) : maskedUrl();
        if (
          changes.workflowId !== undefined &&
          changes.workflowId !== null &&
          !(await repos.webhooks.workflowExists(changes.workflowId))
        )
          return fail('not_found', `workflow ${changes.workflowId} not found`);
        if (changes.url !== undefined) {
          const current = await repos.webhooks.get(id);
          if (current === null) return notFound(id);
          // The kind can't change, so the URL must keep fitting it (REQ-463).
          const mailto = isMailtoUrl(changes.url);
          if (current.kind === 'email' && !mailto)
            return fail('invalid_request', 'an email channel takes a mailto: address');
          if (current.kind !== 'email' && mailto)
            return fail('invalid_request', 'only an email channel takes a mailto: address');
          if (
            (current.kind === 'slack' || current.kind === 'teams') &&
            !changes.url.startsWith('https://')
          )
            return fail('invalid_request', `a ${current.kind} URL must use https`);
          if (current.kind === 'teams_bot') {
            const refused = await teamsBotRefusal(repos, changes.url);
            if (refused !== null) return refused;
          }
        }
        const updated = await repos.webhooks.update(id, changes);
        if (updated === null) return notFound(id);
        await recordAudit(repos.audit, source, {
          area: 'webhooks',
          action: 'endpoint_updated',
          targetType: 'webhook',
          targetId: id,
          summary: {
            changed: Object.keys(changes).sort(),
            ...(changes.url === undefined ? {} : { origin: originOf(changes.url) }),
            ...(changes.enabled === undefined ? {} : { enabled: changes.enabled }),
          },
        });
        return ok(toView(updated));
      });
    },
    rotateSecret: (id, source) =>
      guarded(() =>
        deps.uow.transaction(async (repos) => {
          const current = await repos.webhooks.getForUpdate(id);
          if (current === null) return notFound(id);
          const version = current.secretVersion + 1;
          const { secret, ciphertext, keyChange } = await sealNew(repos, id, version);
          const webhook = await repos.webhooks.update(id, { secret: { version, ciphertext } });
          if (webhook === null) return notFound(id);
          await recordAudit(repos.audit, source, {
            area: 'webhooks',
            action: 'secret_rotated',
            targetType: 'webhook',
            targetId: id,
            summary: {
              secret_version: version,
              ...(keyChange === null ? {} : { workspace_key: keyChange }),
            },
          });
          return ok({ webhook: toView(webhook), secret });
        }),
      ),
    async remove(id, source) {
      return deps.uow.transaction(async (repos) => {
        if (!(await repos.webhooks.remove(id))) return notFound(id);
        await recordAudit(repos.audit, source, {
          area: 'webhooks',
          action: 'endpoint_deleted',
          targetType: 'webhook',
          targetId: id,
          summary: {},
        });
        return ok(null);
      });
    },
    async deliveries(id, opts) {
      return deps.uow.transaction(async ({ webhooks }) => {
        if ((await webhooks.get(id)) === null) return notFound(id);
        return ok(await webhooks.deliveries(id, opts));
      });
    },
    async redeliver(id, deliveryId, source) {
      return deps.uow.transaction(async (repos) => {
        const delivery = await repos.webhooks.redeliver(id, deliveryId);
        if (delivery === null)
          return fail('not_found', `delivery ${deliveryId} of webhook ${id} not found`);
        if (delivery === 'in_flight')
          return fail(
            'delivery_in_flight',
            `delivery ${deliveryId} is being sent now; try again once the attempt ends`,
          );
        await recordAudit(repos.audit, source, {
          area: 'webhooks',
          action: 'delivery_redelivered',
          targetType: 'webhook',
          targetId: id,
          summary: { delivery_id: deliveryId, event_type: delivery.eventType },
        });
        return ok(delivery);
      });
    },
    async test(id, source) {
      return deps.uow.transaction(async (repos) => {
        const endpoint = await repos.webhooks.get(id);
        if (endpoint === null) return notFound(id);
        // Claims skip disabled endpoints, so a test would only wait; say so now instead.
        if (endpoint.disabledAt !== null)
          return fail('invalid_request', `webhook ${id} is disabled; enable it to send a test`);
        const at = (deps.now ?? Date.now)();
        const payload: WebhookTestPayload = {
          type: TEST_EVENT_TYPE,
          timestamp: new Date(at).toISOString(),
          data: { workspace_id: ws(), webhook_id: id },
        };
        const delivery = await repos.webhooks.insertTest({
          id: newDeliveryId(),
          endpointId: id,
          eventId: testEventId(at),
          payload,
        });
        await recordAudit(repos.audit, source, {
          area: 'webhooks',
          action: 'test_queued',
          targetType: 'webhook',
          targetId: id,
          summary: { delivery_id: delivery.id, kind: endpoint.kind },
        });
        return ok(delivery);
      });
    },
  };
}

/** Stored types were checked on the way in; one a later release dropped is left out. */
function toView(r: WebhookEndpointRecord): WebhookView {
  return {
    id: r.id,
    workspaceId: r.workspaceId,
    kind: r.kind,
    url: r.url,
    description: r.description,
    workflowId: r.workflowId,
    secretVersion: r.secretVersion,
    disabledAt: r.disabledAt,
    disabledReason: r.disabledReason,
    failingSince: r.failingSince,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    eventTypes: r.eventTypes.flatMap((t) => {
      const parsed = WebhookEventType.safeParse(t);
      return parsed.success ? [parsed.data] : [];
    }),
  };
}

// A chat channel reads back as `origin/…`; saving that string back would replace the real URL.
// Percent-escapes keep the case they were typed in, so compare without it.
function isMaskedUrl(url: string): boolean {
  const path = URL.parse(url)?.pathname.toUpperCase().replace(/\/+$/, '') ?? '';
  return path.endsWith('/%E2%80%A6');
}

function maskedUrl(): Result<never> {
  return fail(
    'invalid_request',
    'url is the masked read-back form; send the full URL or leave it out',
  );
}

function originOf(url: string): string {
  // An email channel's audit row names the domain only, not the person (REQ-463).
  if (isMailtoUrl(url)) return `mailto:${url.slice(url.lastIndexOf('@'))}`;
  return URL.parse(url)?.origin ?? '';
}
