import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateWebhookRequest, UpdateWebhookRequest, WebhookDelivery } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listTeamsConversations,
  listWebhooks,
  redeliverWebhook,
  rotateWebhookSecret,
  testWebhook,
  updateWebhook,
} from '../api/endpoints.js';
import { WEBHOOK_SECRET_ISSUANCE } from '../app/settings.js';
import { queryKeys } from './query-keys.js';

export type WebhookChange =
  | { kind: 'delete' | 'disable' | 'enable'; id: string }
  | { kind: 'edit'; id: string; body: UpdateWebhookRequest }
  | { kind: 'redeliver'; id: string; deliveryId: string }
  | { kind: 'test'; id: string };
export type WebhookIssue =
  { kind: 'create'; body: CreateWebhookRequest } | { kind: 'rotate'; id: string };

/** Outbound webhooks (REQ-437, REQ-440). */
export function useWebhooks() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.webhooks(),
    queryFn: ({ signal }) => listWebhooks(client, signal),
  });
}

/**
 * The conversations Relay's Teams bot is installed in, for a `teams_bot` endpoint (REQ-462). Null,
 * when Teams approvals are off, replaces a list cached on an earlier visit; any other error keeps it.
 */
export function useTeamsConversations(enabled: boolean) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.teamsConversations(),
    queryFn: ({ signal }) => listTeamsConversations(client, signal),
    enabled,
    retry: false,
  });
}

/**
 * Writes to outbound webhooks. A create or rotate reads `visit` when it starts and hands the
 * signing secret to `issued` with that visit, so the secret never becomes mutation data. Each
 * change runs the page's `failed` or `succeeded` first, then rereads the list and audit.
 */
export function useWebhookWrites<Visit>(handlers: {
  visit: () => Visit;
  issued: (command: WebhookIssue, secret: string, startedDuring: Visit) => void;
  failed: () => void;
  succeeded: (command: WebhookChange) => void;
}) {
  const { client } = useApi();
  const cache = useQueryClient();
  async function refresh(): Promise<void> {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.webhooks() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  }
  const issue = useMutation({
    ...WEBHOOK_SECRET_ISSUANCE,
    mutationFn: async (command: WebhookIssue) => {
      const startedDuring = handlers.visit();
      const issued =
        command.kind === 'create'
          ? await createWebhook(client, command.body)
          : await rotateWebhookSecret(client, command.id);
      handlers.issued(command, issued.secret, startedDuring);
    },
    onSuccess: () => {
      void refresh();
    },
  });
  const change = useMutation({
    mutationFn: async (command: WebhookChange) => {
      switch (command.kind) {
        case 'delete':
          return deleteWebhook(client, command.id);
        case 'disable':
        case 'enable':
          return updateWebhook(client, command.id, { enabled: command.kind === 'enable' });
        case 'edit':
          return updateWebhook(client, command.id, command.body);
        case 'redeliver':
          return redeliverWebhook(client, command.id, command.deliveryId);
        case 'test':
          return testWebhook(client, command.id);
      }
    },
    onError: async () => {
      // The row may be stale (a test on an endpoint disabled meanwhile), so reread it.
      handlers.failed();
      await refresh();
    },
    onSuccess: async (_, command) => {
      handlers.succeeded(command);
      await refresh();
    },
  });
  // For the undo toast: the caller picks the value, and the toast invalidates `refreshKeys`.
  const setEnabled = (id: string, enabled: boolean) => updateWebhook(client, id, { enabled });
  return { issue, change, setEnabled, refreshKeys: [queryKeys.webhooks(), queryKeys.audit()] };
}

/** One webhook's recent deliveries, filtered by state. */
export function useWebhookDeliveries(id: string, state: WebhookDelivery['state'] | '') {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.webhookDeliveries(id, state),
    queryFn: ({ signal }) => listWebhookDeliveries(client, id, state, signal),
  });
}
