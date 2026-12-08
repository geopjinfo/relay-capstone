import { useId, useState, type JSX } from 'react';
import { connectionNamer } from '../app/ai-routes.js';
import {
  readTestedRoute,
  routeTestText,
  setupSteps,
  writeTestedRoute,
  type SetupState,
} from '../app/ai-setup.js';
import { Button } from '../components/button.js';
import {
  useAiRoutes,
  useDefaultRoute,
  useProviderConnections,
  useRouteTest,
} from '../hooks/use-ai-settings.js';
import { refusal, SETTINGS_CARD, SettingsReadState } from './settings-controls.js';

const STATE_TEXT: Record<SetupState, string> = { done: 'Done', next: 'Next', later: 'Later' };
const STATE_CLASS: Record<SetupState, string> = {
  done: 'text-success-text',
  next: 'font-medium',
  later: 'text-fg-muted',
};

/**
 * Admin > AI: the three steps from no AI to a route that answers (REQ-426). Each step reads the
 * same data as its own section below, so finishing one there ticks it here.
 */
export function AiSetup(): JSX.Element {
  const id = useId();
  const { connections } = useProviderConnections();
  const { current } = useDefaultRoute();
  const { routes } = useAiRoutes();
  const test = useRouteTest();
  const [tested, setTested] = useState(readTestedRoute);
  const [status, setStatus] = useState('');

  if (connections.data === undefined) return <SettingsReadState query={connections} />;
  if (current.data === undefined) return <SettingsReadState query={current} />;
  // Without the list, whether the default is live is unknown, so wait rather than guess.
  if (routes.data === undefined) return <SettingsReadState query={routes} />;
  const saved = current.data.route;
  // A retired default can't answer, so it doesn't count as picked.
  const defaultRoute =
    saved !== null && routes.data.some((r) => r.alias === saved && !r.retired) ? saved : null;
  const steps = setupSteps({
    liveConnections: connections.data.filter((c) => c.enabled).length,
    defaultRoute,
    testedRoute: tested,
    retiredDefault: saved !== null && defaultRoute === null ? saved : null,
  });
  const name = connectionNamer(connections.data);

  function send(route: string): void {
    if (test.isPending) return;
    setStatus(`Sending a test prompt through ${route}…`);
    test.mutate(route, {
      onSuccess: (result) => {
        setStatus(routeTestText(result, name));
        // A failure only reopens the step for the route it tested, not one another test passed.
        const before = readTestedRoute();
        const next = result.ok ? route : before === route ? null : before;
        writeTestedRoute(next);
        setTested(next);
      },
      onError: (error) => {
        setStatus(`Could not test ${route}. ${refusal(error, 'Try again.')}`);
      },
    });
  }

  return (
    <article aria-labelledby={`${id}-title`} className={SETTINGS_CARD}>
      <h3 id={`${id}-title`} className="m-0 text-base">
        Set up AI
      </h3>
      <ol className="m-0 grid list-none gap-2 p-0">
        {steps.map((step, index) => (
          <li key={step.key} className="grid gap-1">
            <p className="m-0">
              <span className={STATE_CLASS[step.state]}>{STATE_TEXT[step.state]}:</span>{' '}
              {String(index + 1)}. {step.title}
            </p>
            <p className="m-0 text-sm text-fg-muted">{step.detail}</p>
            {step.key === 'test' && defaultRoute !== null && (
              <Button
                variant={step.state === 'done' ? 'secondary' : 'primary'}
                className="justify-self-start"
                disabled={test.isPending}
                onClick={() => {
                  send(defaultRoute);
                }}
              >
                {test.isPending ? 'Sending…' : 'Send a test prompt'}
              </Button>
            )}
          </li>
        ))}
      </ol>
      <p className="m-0 text-sm text-fg-muted">
        A test is a real call: it is billed to the workspace's run key and shows in the audit log.
      </p>
      <p role="status" className="m-0 empty:hidden">
        {status}
      </p>
    </article>
  );
}
