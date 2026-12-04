import { useQuery } from '@tanstack/react-query';
import type { WebhookDelivery } from '@relay/contract';
import { useState, type JSX } from 'react';
import { useApi } from '../api/api-context.js';
import { listWebhookDeliveries } from '../api/endpoints.js';
import { Button } from '../components/button.js';
import { Time } from '../components/time.js';
import { queryKeys } from '../hooks/query-keys.js';
import { isForbidden, SETTINGS_LABEL, SettingsReadState } from './settings-controls.js';

function isDeliveryState(value: string): value is WebhookDelivery['state'] | '' {
  return value === '' || value === 'pending' || value === 'succeeded' || value === 'dead';
}

export function WebhookDeliveries({
  id,
  busy,
  onRedeliver,
}: {
  id: string;
  busy: boolean;
  onRedeliver: (deliveryId: string, trigger: HTMLButtonElement) => void;
}): JSX.Element {
  const { client } = useApi();
  const [state, setState] = useState<WebhookDelivery['state'] | ''>('');
  const deliveries = useQuery({
    queryKey: queryKeys.webhookDeliveries(id, state),
    queryFn: ({ signal }) => listWebhookDeliveries(client, id, state, signal),
  });
  if (isForbidden(deliveries.error))
    return (
      <SettingsReadState
        query={deliveries}
        forbidden="Only admins and owners can read webhook deliveries."
      />
    );
  return (
    <>
      <h3 className="m-0 text-sm">Recent deliveries</h3>
      <label className={SETTINGS_LABEL}>
        Delivery state
        <select
          className="min-w-0 rounded-control border border-border-strong bg-surface px-2 py-1 font-sans text-sm tracking-normal text-fg normal-case"
          value={state}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (isDeliveryState(value)) setState(value);
          }}
        >
          <option value="">All states</option>
          <option value="pending">Pending</option>
          <option value="succeeded">Succeeded</option>
          <option value="dead">Dead</option>
        </select>
      </label>
      {(deliveries.data === undefined || deliveries.isError) && (
        <SettingsReadState query={deliveries} />
      )}
      {deliveries.data?.length === 0 && <p>No matching deliveries.</p>}
      <ul className="m-0 grid gap-2 p-0" role="list">
        {deliveries.data?.map((delivery) => (
          <li key={delivery.id} className="grid min-w-0 gap-1 border-t border-border pt-2">
            <p className="m-0 font-semibold">
              {delivery.event_type} · <span>{delivery.state}</span>
            </p>
            <code>{delivery.id}</code>
            <p className="m-0">
              Attempts {delivery.attempts}
              {delivery.last_status === null ? '' : ` · HTTP ${String(delivery.last_status)}`}
            </p>
            <p className="m-0">
              Last attempt <Time value={delivery.last_attempt_at} empty="Never" />
            </p>
            <p className="m-0">
              Next attempt <Time value={delivery.next_attempt_at} empty="None scheduled" />
            </p>
            <Button
              variant="secondary"
              className="justify-self-start"
              aria-disabled={busy}
              aria-label={`Redeliver ${delivery.id}`}
              onClick={(event) => {
                if (!busy) onRedeliver(delivery.id, event.currentTarget);
              }}
            >
              Redeliver
            </Button>
          </li>
        ))}
      </ul>
    </>
  );
}
