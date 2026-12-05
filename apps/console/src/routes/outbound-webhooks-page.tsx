import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateWebhookRequest,
  UpdateWebhookRequest,
  Webhook,
  WebhookKind,
} from '@relay/contract';
import { useEffect, useRef, useState, type JSX } from 'react';
import { useApi } from '../api/api-context.js';
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  redeliverWebhook,
  testWebhook,
  rotateWebhookSecret,
  updateWebhook,
} from '../api/endpoints.js';
import { useAnnounce } from '../app/announcer.js';
import { confirmLeavingDuringWebhookIssuance, WEBHOOK_SECRET_ISSUANCE } from '../app/settings.js';
import { Button } from '../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { useUndoToast } from '../components/undo-toast.js';
import { VERBS } from '../copy/copy.js';
import { queryKeys } from '../hooks/query-keys.js';
import { useCredentialNavigationGuard } from '../hooks/use-credential-navigation-guard.js';
import {
  isForbidden,
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';
import { WebhookDeliveries } from './webhook-deliveries.js';
import { WebhookForm } from './webhook-form.js';

const TEST_QUEUED = 'Test message queued. Check the deliveries in a few seconds.';
let testSends = 0;

const KIND_LABELS = {
  standard: 'Signed webhook',
  slack: 'Slack channel',
  teams: 'Teams channel',
  email: 'Email channel',
} as const satisfies Record<WebhookKind, string>;

type WebhookChange =
  | { kind: 'delete' | 'disable' | 'enable'; id: string }
  | { kind: 'edit'; id: string; body: UpdateWebhookRequest }
  | { kind: 'redeliver'; id: string; deliveryId: string }
  | { kind: 'test'; id: string };
type Issue = { kind: 'create'; body: CreateWebhookRequest } | { kind: 'rotate'; id: string };
type Confirmation = {
  command: Exclude<WebhookChange, { kind: 'edit' | 'test' }> | Extract<Issue, { kind: 'rotate' }>;
  copy: ConfirmCopy;
};

export function OutboundWebhooksPage(): JSX.Element {
  const { client } = useApi();
  const webhooks = useQuery({
    queryKey: queryKeys.webhooks(),
    queryFn: ({ signal }) => listWebhooks(client, signal),
  });
  // Unmount management on access loss so any unclaimed signing secret is discarded as well.
  if (isForbidden(webhooks.error) || webhooks.data === undefined)
    return (
      <SettingsReadState
        query={webhooks}
        forbidden="Only admins and owners can manage outbound webhooks."
        unavailable="Outbound webhooks are unavailable in this environment."
      />
    );
  return (
    <WebhookManagement
      webhooks={webhooks.data}
      readError={webhooks.isError && <SettingsReadState query={webhooks} />}
    />
  );
}

function WebhookManagement({
  webhooks,
  readError,
}: {
  webhooks: Webhook[];
  readError: JSX.Element | false;
}): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [tested, setTested] = useState<string | null>(null);
  const announce = useAnnounce();
  const trigger = useRef<HTMLButtonElement>(null);
  const createButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const deliveriesButton = useRef<HTMLButtonElement>(null);
  const visit = useRef<symbol | null>(null);
  const credential = useRef<string | null>(null);
  const [notice, setNotice] = useState<'Webhook created' | 'Signing secret rotated' | null>(null);
  const [copyState, setCopyState] = useState<'ready' | 'copying' | 'copied' | 'failed'>('ready');
  const noticeHeading = useRef<HTMLHeadingElement>(null);
  const manualCopy = useRef<HTMLInputElement>(null);
  const done = useRef<HTMLButtonElement>(null);

  useCredentialNavigationGuard(WEBHOOK_SECRET_ISSUANCE, confirmLeavingDuringWebhookIssuance);
  useEffect(() => {
    function startVisit(): void {
      visit.current ??= Symbol();
    }
    function leaveDocument(): void {
      // The browser can restore the page from memory after navigation.
      visit.current = null;
      credential.current = null;
      if (manualCopy.current !== null) manualCopy.current.value = '';
      setNotice(null);
    }
    startVisit();
    window.addEventListener('pagehide', leaveDocument);
    window.addEventListener('pageshow', startVisit);
    return () => {
      visit.current = null;
      credential.current = null;
      window.removeEventListener('pagehide', leaveDocument);
      window.removeEventListener('pageshow', startVisit);
    };
  }, []);
  useEffect(() => {
    if (notice !== null) noticeHeading.current?.focus();
  }, [notice]);
  useEffect(() => {
    const field = manualCopy.current;
    if (notice === null || copyState !== 'failed' || field === null || credential.current === null)
      return;
    field.value = credential.current;
    field.focus();
    field.select();
    return () => {
      field.value = '';
    };
  }, [copyState, notice]);

  async function refresh(): Promise<void> {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.webhooks() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  }

  const issue = useMutation({
    ...WEBHOOK_SECRET_ISSUANCE,
    mutationFn: async (command: Issue) => {
      const startedDuring = visit.current;
      const issued =
        command.kind === 'create'
          ? await createWebhook(client, command.body)
          : await rotateWebhookSecret(client, command.id);
      // Keep the value out of the mutation result and available only for this visit.
      if (startedDuring !== null && startedDuring === visit.current) {
        if (command.kind === 'create') createButton.current?.form?.reset();
        credential.current = issued.secret;
        setCopyState('ready');
        setNotice(command.kind === 'create' ? 'Webhook created' : 'Signing secret rotated');
      }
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
      // The row may be stale (a test on an endpoint disabled meanwhile), so re-read it.
      setTested(null);
      await refresh();
    },
    onSuccess: async (_, command) => {
      if (command.kind === 'edit' && editing === command.id) {
        if (editButton.current?.closest('li')?.contains(document.activeElement) === true) {
          editButton.current.focus();
        }
        setEditing(null);
      }
      if (command.kind === 'delete' && expanded === command.id) setExpanded(null);
      setTested(command.kind === 'test' ? command.id : null);
      // A fresh key per send, so a second test on the same row is said again at once.
      if (command.kind === 'test') announce(`webhook-test-${String(++testSends)}`, TEST_QUEUED);
      if (
        command.kind === 'delete' &&
        (document.activeElement === trigger.current || document.activeElement === document.body)
      ) {
        createButton.current?.focus();
      }
      if (
        command.kind === 'redeliver' &&
        expanded === command.id &&
        (document.activeElement === trigger.current || document.activeElement === document.body)
      ) {
        // A state filter can remove the row once the delivery becomes pending.
        deliveriesButton.current?.focus();
      }
      await refresh();
    },
  });

  const undo = useUndoToast('webhooks');
  // Disable and enable each offer Undo (REQ-362). Enabling a webhook the api turned off after
  // failures offers none: a plain disable would lose that reason.
  const toggle = (command: { kind: 'disable' | 'enable'; id: string }): void => {
    const webhook = webhooks.find((w) => w.id === command.id);
    undo.withdraw();
    change.mutate(command, {
      onSuccess: () => {
        if (command.kind === 'enable' && webhook?.disabled_reason === 'failing') return;
        const enabled = command.kind === 'disable';
        undo.offer({
          title: command.kind === 'disable' ? 'Webhook disabled' : 'Webhook enabled',
          ...(webhook === undefined ? {} : { description: webhook.url }),
          label: VERBS.undo,
          undo: () => updateWebhook(client, command.id, { enabled }),
          done: enabled ? 'Webhook enabled again.' : 'Webhook disabled again.',
          refresh: [queryKeys.webhooks(), queryKeys.audit()],
        });
      },
    });
  };

  async function copySecret(): Promise<void> {
    const secret = credential.current;
    if (secret === null || copyState === 'copying') return;
    setCopyState('copying');
    try {
      await navigator.clipboard.writeText(secret);
      if (credential.current !== secret) return;
      finishCopy();
    } catch {
      if (credential.current === secret) setCopyState('failed');
    }
  }

  function finishCopy(): void {
    credential.current = null;
    setCopyState('copied');
    done.current?.focus();
  }

  function ask(
    command: Confirmation['command'],
    title: string,
    description: string,
    label: string,
    button: HTMLButtonElement,
  ): void {
    trigger.current = button;
    setConfirm({
      command,
      copy: {
        title,
        description: <span className="wrap-anywhere">{description}</span>,
        confirm: label,
        destructive: true,
      },
    });
  }

  const busy = issue.isPending || change.isPending || notice !== null;
  return (
    <>
      {notice !== null && (
        <section className={SETTINGS_CARD} aria-labelledby="issued-webhook">
          <h2
            id="issued-webhook"
            ref={noticeHeading}
            tabIndex={-1}
            className="m-0"
            aria-describedby="issued-webhook-help"
          >
            {notice}
          </h2>
          <p id="issued-webhook-help" className="m-0">
            Copy the signing secret now. Relay only makes it available here once.
          </p>
          {copyState === 'failed' && (
            <>
              <p role="alert" id="manual-copy-help" className="m-0">
                Automatic copy is unavailable. Use your browser’s Copy command on the selected
                value.
              </p>
              <label className={SETTINGS_LABEL}>
                Signing secret
                <input
                  ref={manualCopy}
                  className={SETTINGS_INPUT}
                  readOnly
                  aria-describedby="manual-copy-help"
                  onCopy={(event) => {
                    const secret = credential.current;
                    if (secret === null) return;
                    // A browser Copy event can carry the value even if async clipboard access is denied.
                    event.clipboardData.setData('text/plain', secret);
                    event.preventDefault();
                    finishCopy();
                  }}
                />
              </label>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {(copyState === 'ready' || copyState === 'copying') && (
              <Button
                aria-disabled={copyState === 'copying'}
                onClick={() => {
                  void copySecret();
                }}
              >
                Copy signing secret
              </Button>
            )}
            <Button
              ref={done}
              variant="secondary"
              onClick={() => {
                credential.current = null;
                setNotice(null);
                (trigger.current ?? createButton.current)?.focus();
              }}
            >
              Done
            </Button>
          </div>
          {copyState === 'copied' && (
            <p role="status" className="m-0">
              Signing secret copied.
            </p>
          )}
        </section>
      )}
      <WebhookForm
        busy={busy}
        submitRef={createButton}
        onSave={(body) => {
          trigger.current = null;
          issue.mutate({ kind: 'create', body });
        }}
      />
      {readError}
      {issue.isError && (
        <p role="alert">
          Could not issue a signing secret. Check the webhook settings and try again.
        </p>
      )}
      {change.isError && <ErrorBanner error={change.error} />}
      {webhooks.length === 0 && <p>No outbound webhooks yet.</p>}
      <ul className="m-0 grid gap-2 p-0" role="list">
        {webhooks.map((webhook) => (
          <li key={webhook.id} className={SETTINGS_CARD}>
            <h2 className="m-0 text-base">{webhook.description || 'Webhook endpoint'}</h2>
            <p className="m-0">{KIND_LABELS[webhook.kind]}</p>
            <p className="m-0 break-all">{webhook.url}</p>
            <p className="m-0">{webhook.event_types.join(', ')}</p>
            <p className="m-0">
              {webhook.workflow_id === null ? 'All workflows' : `Workflow ${webhook.workflow_id}`}
            </p>
            <p className="m-0">
              {webhook.enabled
                ? 'Enabled'
                : webhook.disabled_reason === 'failing'
                  ? 'Disabled after repeated failures'
                  : 'Disabled'}
              {' · '}Signing secret version {webhook.secret_version}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                aria-expanded={editing === webhook.id}
                onClick={(event) => {
                  editButton.current = event.currentTarget;
                  setEditing(editing === webhook.id ? null : webhook.id);
                }}
              >
                Edit webhook
              </Button>
              <Button
                variant="secondary"
                aria-disabled={busy}
                onClick={(event) => {
                  if (busy) return;
                  if (webhook.enabled)
                    ask(
                      { kind: 'disable', id: webhook.id },
                      'Disable webhook?',
                      'This endpoint will stop receiving deliveries until it is enabled again.',
                      'Disable',
                      event.currentTarget,
                    );
                  else toggle({ kind: 'enable', id: webhook.id });
                }}
              >
                {webhook.enabled ? 'Disable webhook' : 'Enable webhook'}
              </Button>
              <Button
                variant="secondary"
                aria-disabled={busy}
                onClick={(event) => {
                  if (!busy)
                    ask(
                      { kind: 'rotate', id: webhook.id },
                      'Rotate signing secret?',
                      'New deliveries will use a new signing secret. Update the receiver to verify them.',
                      'Rotate',
                      event.currentTarget,
                    );
                }}
              >
                Rotate signing secret
              </Button>
              <Button
                variant="secondary"
                aria-disabled={busy}
                onClick={(event) => {
                  if (!busy)
                    ask(
                      { kind: 'delete', id: webhook.id },
                      'Delete webhook?',
                      'This removes the endpoint and its delivery history.',
                      'Delete',
                      event.currentTarget,
                    );
                }}
              >
                Delete webhook
              </Button>
              {webhook.enabled && (
                <Button
                  variant="secondary"
                  aria-disabled={busy}
                  onClick={() => {
                    if (!busy) change.mutate({ kind: 'test', id: webhook.id });
                  }}
                >
                  Send test
                </Button>
              )}
              <Button
                ref={expanded === webhook.id ? deliveriesButton : undefined}
                variant="secondary"
                aria-expanded={expanded === webhook.id}
                onClick={() => {
                  setExpanded(expanded === webhook.id ? null : webhook.id);
                }}
              >
                {expanded === webhook.id ? 'Hide deliveries' : 'View deliveries'}
              </Button>
            </div>
            {tested === webhook.id && webhook.enabled && <p className="m-0">{TEST_QUEUED}</p>}
            {editing === webhook.id && (
              <WebhookForm
                webhook={webhook}
                busy={busy}
                onCancel={() => {
                  editButton.current?.focus();
                  setEditing(null);
                }}
                onSave={({ url, ...rest }) => {
                  undo.withdraw();
                  // A chat channel reads back masked, so resending it would replace the real URL.
                  const body = url === webhook.url ? rest : { url, ...rest };
                  change.mutate({ kind: 'edit', id: webhook.id, body });
                }}
              />
            )}
            {expanded === webhook.id && (
              <WebhookDeliveries
                id={webhook.id}
                busy={busy}
                onRedeliver={(deliveryId, button) => {
                  ask(
                    { kind: 'redeliver', id: webhook.id, deliveryId },
                    'Redeliver event?',
                    'This queues another delivery attempt. The receiver may have processed the event already.',
                    'Redeliver',
                    button,
                  );
                }}
              />
            )}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        copy={confirm?.copy ?? null}
        onCancel={() => {
          setConfirm(null);
          trigger.current?.focus();
        }}
        onConfirm={() => {
          if (confirm === null) return;
          const { command } = confirm;
          setConfirm(null);
          // Any change to the list withdraws an open Undo, which could now act on a stale row.
          undo.withdraw();
          if (command.kind === 'rotate') issue.mutate(command);
          else if (command.kind === 'disable') toggle({ kind: 'disable', id: command.id });
          else change.mutate(command);
        }}
      />
    </>
  );
}
