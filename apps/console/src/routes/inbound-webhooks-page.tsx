import type { JSX } from 'react';
import { Link } from '@tanstack/react-router';
import { CopyButton } from '../components/copy-button.js';
import { EmptyState } from '../components/empty-state.js';
import { Panel } from '../components/panel.js';
import { usePublishedTriggers } from '../hooks/use-published-triggers.js';
import { SettingsReadState } from './settings-controls.js';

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
      <p className="m-0 flex items-start gap-2 rounded-control border border-border bg-subtle p-3 text-sm text-fg-muted">
        <span aria-hidden="true">↧</span>
        <span>
          Publish a workflow with a webhook trigger to create an inbound URL. Send a JSON object
          with <code>POST</code> and <code>Content-Type: application/json</code>. Set{' '}
          <code>X-Relay-Secret</code> to the secret configured in the published workflow. If the
          trigger also sets <code>signing_secret</code>, include the Standard Webhooks headers{' '}
          <code>webhook-id</code>, <code>webhook-timestamp</code> and <code>webhook-signature</code>
          .
        </span>
      </p>
      {workflows.isError && <SettingsReadState query={workflows} />}
      <Panel titleId="inbound-webhooks-title" title="Inbound" flush>
        {hooks.length === 0 ? (
          <EmptyState compact title="No published inbound webhooks yet." />
        ) : (
          <div className="table-scroll" role="region" aria-label="Inbound table" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Workflow</th>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Secret</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {hooks.map(({ id, name, url }) => (
                  <tr key={id} className="border-t border-border">
                    <th scope="row" className="py-2.5 pr-3 font-normal">
                      <Link to="/workflows/$workflowId" params={{ workflowId: id }}>
                        {name}
                      </Link>
                    </th>
                    <td className="py-2.5 pr-3 font-mono text-sm wrap-anywhere">{url}</td>
                    <td className="py-2.5 pr-3 text-sm text-fg-muted">
                      Uses the published workflow secret
                    </td>
                    <td className="py-2.5 pr-3">
                      <CopyButton value={url} label={`Copy webhook URL for ${name}`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </>
  );
}
