// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- The setup entry point uses Zod Mini under the console CSP.
import { SetupInviteReceipt, SetupResponse, type SetupWrite } from '@relay/contract/setup';
import type { AuthMethods, InviteWrite, SessionView } from '@relay/contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState, type JSX, type ReactNode, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { useApi } from '../api/api-context.js';
import { Button } from '../components/button.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Time } from '../components/time.js';
import { queryKeys } from '../hooks/query-keys.js';
import { WorkspaceSetup } from './setup-context.js';

const path = '/workspace/setup';
const field = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';
type Progress = NonNullable<SetupResponse['progress']>;
type WithoutVersion<T> = T extends SetupWrite ? Omit<T, 'version'> : never;
type Command = WithoutVersion<SetupWrite>;
export function EnabledSetup({
  methods,
  session,
  children,
}: {
  methods: AuthMethods;
  session: SessionView;
  children: ReactNode;
}): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  const router = useRouter();
  const setupKey = queryKeys.workspaceSetup(session.user.id);
  const status = useQuery({
    queryKey: setupKey,
    queryFn: async ({ signal }) =>
      SetupResponse.parse((await client.request<unknown>(path, { signal, cookieOnly: true })).body),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const change = useMutation({
    mutationFn: async (body: SetupWrite) =>
      SetupResponse.parse(
        (await client.request<unknown>(path, { method: 'PUT', body, cookieOnly: true })).body,
      ),
    onMutate: () => cache.cancelQueries({ queryKey: setupKey }),
    onSuccess: (setup, { action }) => {
      cache.setQueryData(setupKey, setup);
      if (action === 'finish' && setup.progress?.workflow_id) {
        void cache.invalidateQueries({ queryKey: queryKeys.workflows() });
        void cache.invalidateQueries({ queryKey: queryKeys.workflowPages() });
        void router.navigate({
          to: '/workflows/$workflowId/builder',
          params: { workflowId: setup.progress.workflow_id },
        });
      }
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 409) await status.refetch();
    },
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
  submit,
}: {
  progress: Progress;
  name: string;
  method: SessionView['method'];
  oidc: boolean;
  pending: boolean;
  error: Error | null;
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
      className="grid max-w-xl gap-4 rounded-control border border-border bg-surface p-5"
    >
      <h1 id="setup-title" className="m-0" tabIndex={-1} ref={title}>
        Set up your workspace
      </h1>
      {error !== null && <ErrorBanner error={error} />}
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
      <div>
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
  const { client } = useApi();
  const cache = useQueryClient();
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
  const issue = useMutation({
    mutationFn: async (body: InviteWrite) => {
      const signal = visit.current?.signal;
      if (signal === undefined) return;
      const { body: invite } = await client.request<unknown>('/workspace/invites', {
        method: 'POST',
        body,
        cookieOnly: true,
        signal,
      });
      if (!signal.aborted) setIssued(SetupInviteReceipt.parse(invite));
    },
    onMutate: () => {
      onBusy(true);
    },
    onSettled: () => {
      onBusy(false);
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: queryKeys.audit() }),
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
