import type { CreateWebhookRequest, Webhook } from '@relay/contract';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- The webhook event enum uses Zod Mini under the console CSP.
import { WebhookEventType } from '@relay/contract/webhook-events';
import { useState, type JSX, type Ref, type SubmitEvent } from 'react';
import { Button } from '../components/button.js';
import { SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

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
  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const url = fields.get('url');
    const description = fields.get('description');
    const workflow = fields.get('workflow');
    const event_types = fields
      .getAll('events')
      .filter((value): value is WebhookEventType => WebhookEventType.safeParse(value).success);
    if (typeof url !== 'string' || typeof description !== 'string' || typeof workflow !== 'string')
      return;
    if (!isEndpointUrl(url)) {
      setInvalid('Enter an HTTP or HTTPS URL without a username or password.');
      return;
    }
    if (event_types.length === 0) {
      setInvalid('Choose at least one event type.');
      return;
    }
    setInvalid('');
    onSave({
      url,
      description: description.trim(),
      event_types,
      workflow_id: workflow.trim() || null,
    });
  }

  return (
    <form
      className={SETTINGS_CARD}
      onSubmit={submit}
      aria-label={webhook === undefined ? 'Create webhook' : 'Edit webhook'}
    >
      <label className={SETTINGS_LABEL}>
        Endpoint URL
        <input
          className={SETTINGS_INPUT}
          name="url"
          type="url"
          maxLength={2048}
          required
          defaultValue={webhook?.url}
        />
      </label>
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
        <legend className="label-caps">Run events</legend>
        {WebhookEventType.options.map((value) => (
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
