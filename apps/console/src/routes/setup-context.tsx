import type { AuthMethods, SessionView } from '@relay/contract';
import { Component, createContext, lazy, Suspense, use, type JSX, type ReactNode } from 'react';
import { Button } from '../components/button.js';
import { useBootFlags } from '../hooks/use-profile.js';

// A lazy chunk, so token tabs and the first load keep the REQ-244 budget. Every production
// session with the flag on loads it, since only the setup read says who is an eligible owner.
const EnabledSetup = lazy(async () => {
  const module = await import('./setup-wizard.js');
  return { default: module.EnabledSetup };
});

/**
 * The wizard chunk sits above the page's own error boundary, so a failed chunk load (say, after a
 * deploy removed its hash) must fall back to the page rather than take down the whole shell.
 */
class SetupChunkBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error('first-run setup failed to load', error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export const WorkspaceSetup = createContext<{
  name: string;
  resume?: () => void;
  pending: boolean;
} | null>(null);

export function WorkspaceSetupLink(): JSX.Element {
  const setup = use(WorkspaceSetup);
  return (
    <>
      {setup?.name ?? 'Default workspace'}
      {setup?.resume !== undefined && (
        <Button variant="ghost" disabled={setup.pending} onClick={setup.resume}>
          Resume setup
        </Button>
      )}
    </>
  );
}

export function SetupGate({
  methods,
  session,
  children,
}: {
  methods: AuthMethods;
  session: SessionView;
  children: ReactNode;
}): JSX.Element {
  const boot = useBootFlags();
  if (
    boot?.profile !== 'production' ||
    !boot.flags.some((flag) => flag.name === 'RELAY_SETUP_WIZARD' && flag.value)
  ) {
    return <>{children}</>;
  }
  return (
    <SetupChunkBoundary fallback={children}>
      <Suspense fallback={children}>
        <EnabledSetup key={session.user.id} methods={methods} session={session}>
          {children}
        </EnabledSetup>
      </Suspense>
    </SetupChunkBoundary>
  );
}
