import type { SetupInviteReceipt, SetupResponse, SetupWrite } from '@relay/contract/setup';
import type { AuthMethods, SessionView } from '@relay/contract';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState, type JSX, type ReactNode, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Time } from '../components/time.js';
import { useSetupInvite, useWorkspaceSetup } from '../hooks/use-workspace-setup.js';
import { WorkspaceSetup } from './setup-context.js';

const field = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';
type Progress = NonNullable<SetupResponse['progress']>;
type WithoutVersion<T> = T extends SetupWrite ? Omit<T, 'version'> : never;
type Command = WithoutVersion<SetupWrite>;
type WizardStep = Exclude<Progress['step'], 'complete'>;

const STEPS: ReadonlyArray<{ step: WizardStep; label: string }> = [
  { step: 'name', label: 'Workspace name' },
  { step: 'sign_in', label: 'Check sign-in' },
  { step: 'invite', label: 'Invite teammates' },
  { step: 'workflow', label: 'Choose a workflow' },
];

/** Where setup is, as numbered tabs whose underline fills as each step opens (D-2386, D-2488); a list, since steps are discrete. */
function StepStrip({ step }: { step: WizardStep }): JSX.Element {
  const at = STEPS.findIndex((s) => s.step === step);
  return (
    <ol
      aria-label="Setup progress"
      className="m-0 grid list-none grid-cols-2 border-b border-border p-0 sm:grid-cols-4"
    >
      {STEPS.map((s, index) => (
        <li
          key={s.step}
          aria-current={index === at ? 'step' : undefined}
          data-done={index < at ? '' : undefined}
          className={`relative px-3 pt-2.5 pb-3 text-xs ${index === at ? 'font-medium text-fg' : 'text-fg-muted'}`}
        >
          <span className="sr-only">Step </span>
          <span className="font-mono">{index + 1}</span>
          <span className="sr-only"> of {STEPS.length}:</span> {s.label}
          {index <= at && (
            <span
              aria-hidden="true"
              className={`absolute inset-x-0 bottom-0 h-0.5 ${index === at ? 'step-fill bg-accent' : 'bg-accent/40'}`}
            />
          )}
        </li>
      ))}
    </ol>
  );
}

export function EnabledSetup({
  methods,
  session,
  children,
}: {
  methods: AuthMethods;
  session: SessionView;
  children: ReactNode;
}): JSX.Element {
  const router = useRouter();
  // Which way the last move went, so the next step slides in from that side.
  const [back, setBack] = useState(false);
  const { status, change } = useWorkspaceSetup(session.user.id, (workflowId) => {
    void router.navigate({ to: '/workflows/$workflowId/builder', params: { workflowId } });
  });

  if (status.data === undefined || status.isError) {
    return (
      <>
        {status.isError && (
          <ErrorBanner error={status.error} onRetry={() => void status.refetch()} />
        )}
        {children}
      </>
    );
  }
  const { name, progress } = status.data;
  if (progress === null) {
    return <WorkspaceSetup value={{ name, pending: false }}>{children}</WorkspaceSetup>;
  }

  const submit = (command: Command) => {
    setBack(command.action === 'back');
    change.mutate({ ...command, version: progress.version });
  };
  if (!progress.paused && progress.step !== 'complete') {
    return (
      <Wizard
        key={progress.step}
        progress={progress}
        name={name}
        method={session.method}
        oidc={methods.oidc}
        pending={change.isPending}
        error={change.error}
        back={back}
        submit={submit}
      />
    );
  }
  return (
    <WorkspaceSetup
      value={{
        name,
        pending: change.isPending,
        ...(progress.paused
          ? {
              resume: () => {
                submit({ action: 'resume' });
              },
            }
          : {}),
      }}
    >
      {/* A 409 here means another tab paused or finished setup; the refetch already shows that. */}
      {change.error !== null &&
        !(change.error instanceof ApiError && change.error.status === 409) && (
          <ErrorBanner error={change.error} />
        )}
      {children}
    </WorkspaceSetup>
  );
}

function Wizard({
  progress,
  name,
  method,
  oidc,
  pending,
  error,
  back,
  submit,
}: {
  progress: Progress;
  name: string;
  method: SessionView['method'];
  oidc: boolean;
  pending: boolean;
  error: Error | null;
  back: boolean;
  submit: (command: Command) => void;
}): JSX.Element {
  const title = useRef<HTMLHeadingElement>(null);
  const [issuing, setIssuing] = useState(false);
  useEffect(() => {
    title.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby="setup-title"
      className="mx-auto grid w-full max-w-xl overflow-hidden rounded-control border border-border bg-surface shadow-card sm:mt-6"
    >
      {progress.step !== 'complete' && <StepStrip step={progress.step} />}
      <div className="grid gap-4 p-6">
        <h1 id="setup-title" className="m-0 text-xl" tabIndex={-1} ref={title}>
          Set up your workspace
        </h1>
        {error !== null && <ErrorBanner error={error} />}
        {/* Keyed by step, as the wizard itself is, so each step slides in on its own. */}
        <div
          key={progress.step}
          className="step-slide grid gap-4"
          {...(back ? { 'data-direction': 'back' } : {})}
        >
          {progress.step === 'name' && (
            <form
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                const name = new FormData(event.currentTarget).get('name');
                if (typeof name === 'string') submit({ action: 'name', name });
              }}
            >
              <label className="grid gap-1">
                Workspace name
                <input
                  className={field}
                  name="name"
                  defaultValue={name}
                  required
                  maxLength={120}
                  disabled={pending}
                />
              </label>
              <div>
                <Button type="submit" disabled={pending}>
                  Save and continue
                </Button>
              </div>
            </form>
          )}
          {progress.step === 'sign_in' && (
            <>
              <h2 className="m-0">Check sign-in</h2>
              <p className="m-0">
                You signed in with {method === 'local' ? 'local credentials' : 'OIDC'}.
              </p>
              <div>
                <Button
                  disabled={pending}
                  onClick={() => {
                    submit({ action: 'check_sign_in' });
                  }}
                >
                  Confirm sign-in
                </Button>
              </div>
            </>
          )}
          {progress.step === 'invite' && (
            <>
              <h2 className="m-0">Invite teammates</h2>
              {oidc ? (
                <SetupInvite disabled={pending} onBusy={setIssuing} />
              ) : (
                <p className="m-0">Teammate invitations require OIDC sign-in.</p>
              )}
              <div>
                <Button
                  disabled={pending || issuing}
                  onClick={() => {
                    submit({ action: 'continue' });
                  }}
                >
                  Continue
                </Button>
              </div>
            </>
          )}
          {progress.step === 'workflow' && (
            <>
              <h2 className="m-0">Choose a workflow</h2>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={pending}
                  onClick={() => {
                    submit({ action: 'finish', choice: 'showcase' });
                  }}
                >
                  Start with a showcase
                </Button>
                <Button
                  variant="secondary"
                  disabled={pending}
                  onClick={() => {
                    submit({ action: 'finish', choice: 'blank' });
                  }}
                >
                  Start with a blank workflow
                </Button>
              </div>
            </>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {progress.step !== 'name' && (
            <Button
              variant="secondary"
              disabled={pending || issuing}
              onClick={() => {
                submit({ action: 'back' });
              }}
            >
              Back
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={pending || issuing}
            onClick={() => {
              submit({ action: 'skip' });
            }}
          >
            Skip setup for now
          </Button>
        </div>
      </div>
    </section>
  );
}

function SetupInvite({
  disabled,
  onBusy,
}: {
  disabled: boolean;
  onBusy: (busy: boolean) => void;
}): JSX.Element {
  const [issued, setIssued] = useState<SetupInviteReceipt | null>(null);
  const visit = useRef<AbortController | null>(null);
  useEffect(() => {
    const start = () => {
      visit.current ??= new AbortController();
    };
    const end = () => {
      visit.current?.abort();
      visit.current = null;
    };
    const hide = () => {
      end();
      setIssued(null);
    };
    start();
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', start);
    return () => {
      end();
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', start);
    };
  }, []);
  const issue = useSetupInvite({
    signal: () => visit.current?.signal,
    issued: setIssued,
    busy: onBusy,
  });

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const email = fields.get('email');
    const role = fields.get('role');
    if (
      typeof email !== 'string' ||
      (role !== 'viewer' && role !== 'editor' && role !== 'approver' && role !== 'admin')
    )
      return;
    issue.mutate({ email, role });
  }

  return (
    <>
      {issue.error !== null && <ErrorBanner error={issue.error} />}
      {issued === null ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={submit}>
          <label className="grid gap-1">
            Invite email
            <input
              className={field}
              name="email"
              type="email"
              required
              maxLength={254}
              disabled={disabled || issue.isPending}
            />
          </label>
          <label className="grid gap-1">
            Invite role
            <select className={field} name="role" disabled={disabled || issue.isPending}>
              <option value="viewer">Viewer</option>
              <option value="editor">Editor</option>
              <option value="approver">Approver</option>
              <option value="admin">Admin</option>
            </select>
          </label>
          <Button type="submit" disabled={disabled || issue.isPending}>
            Create invitation
          </Button>
        </form>
      ) : (
        <div className="grid gap-2" role="status">
          <p className="m-0">
            Share this token privately with the invitee. It expires{' '}
            <Time value={issued.expires_at} />.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input className={field} aria-label="Invitation token" value={issued.token} readOnly />
            <CopyButton label="Copy invitation token" value={issued.token} />
            <Button
              variant="secondary"
              onClick={() => {
                setIssued(null);
              }}
            >
              Dismiss token
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
