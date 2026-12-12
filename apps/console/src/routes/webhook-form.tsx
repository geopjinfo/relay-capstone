import type {
  CreateWebhookRequest,
  TeamsConversation,
  Webhook,
  WebhookKind,
} from '@relay/contract';
import {
  AI_DRIFT_EVENT_TYPE,
  AI_ENUM_DRIFT_EVENT_TYPE,
  isMailtoUrl,
  SPEND_ANOMALY_EVENT_TYPE,
  SPEND_DIGEST_EVENT_TYPE,
  WebhookEventType,
} from '@relay/contract/webhook-events';
import { useId, useState, type JSX, type Ref, type SubmitEvent } from 'react';
import { Button } from '../components/button.js';
import { useBootFlags } from '../hooks/use-profile.js';
import { useTeamsConversations } from '../hooks/use-webhooks.js';
import { SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

const KIND_OPTIONS = [
  ['standard', 'Signed webhook (JSON)'],
  ['slack', 'Slack message'],
  ['teams', 'Teams message'],
  ['email', 'Email'],
] as const satisfies readonly (readonly [WebhookKind, string])[];
const TEAMS_BOT_OPTION = ['teams_bot', 'Teams (Relay bot)'] as const;

const isKind = (value: unknown): value is WebhookKind =>
  value === TEAMS_BOT_OPTION[0] || KIND_OPTIONS.some(([kind]) => kind === value);

const CONVERSATION_TYPES = {
  channel: 'channel',
  groupChat: 'group chat',
  personal: 'personal chat',
} as const satisfies Record<TeamsConversation['conversation_type'], string>;

// One plain address, by the api's own rule (REQ-463).
const isEmailAddress = (value: string): boolean => isMailtoUrl(`mailto:${value}`);

const isChat = (kind: WebhookKind): boolean =>
  kind === 'slack' || kind === 'teams' || kind === 'teams_bot';

function isEndpointUrl(value: string): boolean {
  try {
    const { protocol, username, password } = new URL(value);
    return (protocol === 'http:' || protocol === 'https:') && username === '' && password === '';
  } catch {
    return false;
  }
}

export function WebhookForm({
  webhook,
  busy,
  submitRef,
  onSave,
  onCancel,
}: {
  webhook?: Webhook;
  busy: boolean;
  submitRef?: Ref<HTMLButtonElement>;
  onSave: (body: CreateWebhookRequest) => void;
  onCancel?: () => void;
}): JSX.Element {
  const [invalid, setInvalid] = useState('');
  // The kind can't change on an edit; on a create it decides what the destination field asks for.
  const [chosenKind, setChosenKind] = useState<WebhookKind>(webhook?.kind ?? 'standard');
  const email = chosenKind === 'email';
  // Only a create picks a conversation; the bot kind is offered once the api lists where it is.
  const conversations = useTeamsConversations(webhook === undefined);
  // Kept once loaded, so a failed refetch can't swap the picker back to a free URL mid-form; a
  // 404 (Teams approvals turned off since) replaces it with null and stops offering the kind.
  const listed = webhook === undefined ? conversations.data : undefined;
  const botOffered = listed !== undefined && listed !== null;
  // A bot kind picked before the list went away falls back to a plain endpoint.
  const kindShown = chosenKind === 'teams_bot' && !botOffered ? 'standard' : chosenKind;
  const picking = botOffered && kindShown === 'teams_bot';
  // The api refuses ai.spend_anomaly, ai.spend_digest and ai.health_drift without the job that
  // sends them (REQ-598, REQ-599, REQ-376); an edit keeps one already set.
  const boot = useBootFlags();
  const flagOn = (flag: string): boolean =>
    boot?.profile === 'production' && boot.flags.some(({ name, value }) => name === flag && value);
  const gated = new Map<WebhookEventType, string>([
    [SPEND_ANOMALY_EVENT_TYPE, 'RELAY_SPEND_ANOMALIES'],
    [SPEND_DIGEST_EVENT_TYPE, 'RELAY_AI_INSIGHTS'],
    [AI_DRIFT_EVENT_TYPE, 'RELAY_AI_DRIFT'],
    [AI_ENUM_DRIFT_EVENT_TYPE, 'RELAY_AI_DRIFT'],
  ]);
  const eventChoices = WebhookEventType.options.filter((value) => {
    const flag = gated.get(value);
    return flag === undefined || flagOn(flag) || webhook?.event_types.includes(value) === true;
  });
  const hintId = useId();
  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const url = fields.get('url');
    const description = fields.get('description');
    const workflow = fields.get('workflow');
    const kind = webhook?.kind ?? kindShown;
    const event_types = fields
      .getAll('events')
      .filter((value): value is WebhookEventType => WebhookEventType.safeParse(value).success);
    if (typeof url !== 'string' || typeof description !== 'string' || typeof workflow !== 'string')
      return;
    if (kind === 'email' && !isEmailAddress(url.trim())) {
      setInvalid('Enter one email address, with no name or second address.');
      return;
    }
    if (picking && url === '') {
      setInvalid('Choose the Teams conversation to post to.');
      return;
    }
    if (kind !== 'email' && !isEndpointUrl(url)) {
      setInvalid('Enter an HTTP or HTTPS URL without a username or password.');
      return;
    }
    // An edit that keeps the masked URL sends no URL, so only a typed one is checked.
    if (isChat(kind) && url !== webhook?.url && URL.parse(url)?.protocol !== 'https:') {
      setInvalid('A Slack or Teams URL must use HTTPS.');
      return;
    }
    if (event_types.length === 0) {
      setInvalid('Choose at least one event type.');
      return;
    }
    setInvalid('');
    onSave({
      url: kind === 'email' ? `mailto:${url.trim()}` : url,
      description: description.trim(),
      event_types,
      workflow_id: workflow.trim() || null,
      ...(webhook === undefined && kind !== 'standard' ? { kind } : {}),
    });
  }

  return (
    <form
      className={SETTINGS_CARD}
      onSubmit={submit}
      aria-label={webhook === undefined ? 'Create webhook' : 'Edit webhook'}
    >
      {webhook === undefined && (
        <label className={SETTINGS_LABEL}>
          Send as
          <select
            className={SETTINGS_INPUT}
            name="kind"
            value={kindShown}
            onChange={(e) => {
              const next = e.currentTarget.value;
              if (isKind(next)) setChosenKind(next);
              setInvalid('');
            }}
          >
            {[...KIND_OPTIONS, ...(botOffered ? [TEAMS_BOT_OPTION] : [])].map(([kind, label]) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}
      {picking ? (
        <>
          <label className={SETTINGS_LABEL}>
            Teams conversation
            <select
              className={SETTINGS_INPUT}
              name="url"
              defaultValue=""
              aria-describedby={listed.length === 0 ? hintId : undefined}
            >
              <option value="">Choose a conversation</option>
              {listed.map((c) => (
                <option key={c.conversation_id} value={c.bot_url}>
                  {c.name} ({CONVERSATION_TYPES[c.conversation_type]})
                </option>
              ))}
            </select>
          </label>
          {listed.length === 0 && (
            <p id={hintId} className="m-0 text-sm">
              The Relay bot isn’t in any Teams conversation yet. Add its app to a team or chat in
              Teams, then come back.
            </p>
          )}
        </>
      ) : (
        <label className={SETTINGS_LABEL}>
          {email ? 'Email address' : 'Endpoint URL'}
          <input
            key={email ? 'email' : 'url'}
            className={SETTINGS_INPUT}
            name="url"
            // Checked on submit with the api's rule, so the message names what is wrong.
            type={email ? 'text' : 'url'}
            inputMode={email ? 'email' : undefined}
            maxLength={email ? 254 : 2048}
            required
            defaultValue={email ? webhook?.url.replace(/^mailto:/, '') : webhook?.url}
            aria-describedby={webhook !== undefined && isChat(webhook.kind) ? hintId : undefined}
          />
        </label>
      )}
      {webhook !== undefined && isChat(webhook.kind) && (
        <p id={hintId} className="m-0 text-sm">
          {webhook.kind === 'teams_bot'
            ? 'The saved conversation address stays hidden. Leave it as shown to keep it; to post to another conversation, create a new endpoint.'
            : 'The saved URL stays hidden because it works as a password for the channel. Leave it as shown to keep it, or paste a new one.'}
        </p>
      )}
      <label className={SETTINGS_LABEL}>
        Description (optional)
        <input
          className={SETTINGS_INPUT}
          name="description"
          maxLength={200}
          defaultValue={webhook?.description}
        />
      </label>
      <label className={SETTINGS_LABEL}>
        Workflow ID (optional)
        <input
          className={SETTINGS_INPUT}
          name="workflow"
          maxLength={100}
          defaultValue={webhook?.workflow_id ?? ''}
        />
      </label>
      <fieldset className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
        <legend className="label-caps">Events</legend>
        {eventChoices.map((value) => (
          <label key={value} className="inline-flex min-w-0 items-center gap-1 text-sm">
            <input
              type="checkbox"
              name="events"
              value={value}
              defaultChecked={webhook?.event_types.includes(value)}
            />
            {value}
          </label>
        ))}
      </fieldset>
      {invalid !== '' && (
        <p className="m-0" role="alert">
          {invalid}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button ref={submitRef} type="submit" aria-disabled={busy}>
          {webhook === undefined ? 'Create webhook' : 'Save webhook'}
        </Button>
        {onCancel !== undefined && (
          <Button variant="secondary" onClick={onCancel}>
            Cancel edit
          </Button>
        )}
      </div>
    </form>
  );
}
