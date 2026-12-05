import type { JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { CopyButton } from '../components/copy-button.js';
import { usePublishedTriggers } from '../hooks/use-published-triggers.js';
import { SETTINGS_CARD, SettingsReadState } from './settings-controls.js';

export function InboundWebhooksPage(): JSX.Element {
  const workflows = usePublishedTriggers();
  if (workflows.data === undefined) {
    return (
      <SettingsReadState
        query={workflows}
        unavailable="Inbound webhook settings are unavailable in this environment."
      />
    );
  }
  const hooks = workflows.data.flatMap(({ id, name, trigger }) =>
    trigger.type === 'webhook' && trigger.path !== null
      ? [{ id, name, url: new URL(trigger.path, window.location.origin).href }]
      : [],
  );

  return (
    <>
      <p className="m-0">
        Publish a workflow with a webhook trigger to create an inbound URL. Send a JSON object with{' '}
        <code>POST</code> and <code>Content-Type: application/json</code>. Set{' '}
        <code>X-Relay-Secret</code> to the secret configured in the published workflow. If the
        trigger also sets <code>signing_secret</code>, include the Standard Webhooks headers{' '}
        <code>webhook-id</code>, <code>webhook-timestamp</code> and <code>webhook-signature</code>.
      </p>
      {workflows.isError && <SettingsReadState query={workflows} />}
      {hooks.length === 0 ? (
        <p>No published inbound webhooks yet.</p>
      ) : (
        <ul className="m-0 grid gap-2 p-0" role="list">
          {hooks.map(({ id, name, url }) => (
            <li key={id} className={SETTINGS_CARD}>
              <h2 className="m-0 text-base">
                <Link to="/workflows/$workflowId" params={{ workflowId: id }}>
                  {name}
                </Link>
              </h2>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <code className="break-all">{url}</code>
                <CopyButton value={url} label={`Copy webhook URL for ${name}`} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
