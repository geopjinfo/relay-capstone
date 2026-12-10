import type { AccessPolicy, AccessPolicyWrite, JoinMode } from '@relay/contract';
import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import { useAccessPolicy } from '../../hooks/use-org-settings.js';
import { refusal, SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from '../settings-controls.js';

const MODES: ReadonlyArray<{ mode: JoinMode; label: string; hint: string }> = [
  {
    mode: 'invite_only',
    label: 'Invite only',
    hint: 'Only people an admin invites can join.',
  },
  {
    mode: 'allowed_domains',
    label: 'Allowed email domains',
    hint: 'Anyone whose verified email or sign-in provider is on these domains can join.',
  },
  { mode: 'anyone', label: 'Anyone', hint: 'Anyone who can sign in can join.' },
];

// Same shape as the contract's EmailDomain, which the console can't import by value.
const DOMAIN = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** The domains typed one per line or comma-separated, lower-cased, with what's wrong if any. */
export function parseDomains(text: string): { domains: string[]; problem: string | null } {
  const domains = text
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d !== '');
  const bad = domains.find((d) => d.length > 253 || !DOMAIN.test(d));
  if (bad !== undefined) return { domains, problem: `${bad} isn't a domain like example.com.` };
  if (new Set(domains).size !== domains.length)
    return { domains, problem: 'List each domain once.' };
  if (domains.length > 50) return { domains, problem: 'List 50 domains at most.' };
  return { domains, problem: null };
}

function PolicyForm(props: { policy: AccessPolicy; writable: boolean }): JSX.Element {
  const { save } = useAccessPolicy();
  const ids = { domains: useId(), role: useId(), hint: useId(), problem: useId() };
  const domainsInput = useRef<HTMLTextAreaElement>(null);
  const [mode, setMode] = useState<JoinMode>(props.policy.mode);
  const [text, setText] = useState(props.policy.domains.join('\n'));
  const [role, setRole] = useState(props.policy.default_role);
  // What's wrong with the domains, tied to the field; the live line is only for the save.
  const [problem, setProblem] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const locked = props.policy.locked_by_env || !props.writable;
  const edited = (): void => {
    setStatus('');
  };

  const domainsPreview =
    mode === 'allowed_domains' ? parseDomains(text) : { domains: [], problem: null };

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (locked || save.isPending) return;
    // Only this mode keeps a list, so a hidden one left from before can't block the save.
    const parsed = mode === 'allowed_domains' ? domainsPreview : { domains: [], problem: null };
    const found =
      mode === 'allowed_domains' && parsed.domains.length === 0
        ? 'List at least one domain, or pick another option.'
        : parsed.problem;
    setProblem(found);
    if (found !== null) {
      setStatus('');
      domainsInput.current?.focus();
      return;
    }
    const write: AccessPolicyWrite = { mode, domains: parsed.domains, default_role: role };
    setStatus('');
    save.mutate(write, {
      onSuccess: () => {
        setStatus('Saved.');
      },
      onError: (error) => {
        setStatus(`Couldn't save. ${refusal(error, 'Check your connection and try again.')}`);
      },
    });
  };

  return (
    <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Who may join">
      {props.policy.locked_by_env && (
        <p role="note">
          This install sets the policy from its environment, so it can&apos;t be changed here.
        </p>
      )}
      <fieldset className={SETTINGS_CARD} disabled={locked}>
        <legend className="label-caps">Who may join</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {MODES.map((m) => (
            <label
              key={m.mode}
              className="grid cursor-pointer grid-cols-[auto_1fr] items-start gap-2 rounded-control border border-border p-3 has-[:checked]:border-accent has-[:checked]:bg-accent/5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent"
            >
              <input
                type="radio"
                name="join-mode"
                value={m.mode}
                checked={mode === m.mode}
                onChange={() => {
                  setMode(m.mode);
                  setProblem(null);
                  edited();
                }}
              />
              <span>
                <span className="font-medium">{m.label}</span>
                <span className="block text-sm text-fg-muted">{m.hint}</span>
              </span>
            </label>
          ))}
        </div>
        {mode === 'allowed_domains' && (
          <div className="grid gap-1">
            <label htmlFor={ids.domains} className={SETTINGS_LABEL}>
              Domains
            </label>
            <textarea
              ref={domainsInput}
              id={ids.domains}
              className={`${SETTINGS_INPUT} min-h-20 max-w-96`}
              aria-describedby={problem === null ? ids.hint : `${ids.problem} ${ids.hint}`}
              aria-invalid={problem !== null}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                edited();
              }}
            />
            {problem !== null && (
              <p id={ids.problem} className="m-0 text-sm text-danger-text">
                {problem}
              </p>
            )}
            <p id={ids.hint} className="m-0 text-sm text-fg-muted">
              One per line, like example.com. Subdomains need their own line.
            </p>
            {domainsPreview.problem === null && domainsPreview.domains.length > 0 && (
              <ul aria-label="Domains that can join" className="m-0 flex flex-wrap gap-1 p-0">
                {domainsPreview.domains.map((domain) => (
                  <li
                    key={domain}
                    className="list-none rounded-control border border-border px-2 py-0.5 font-mono text-sm"
                  >
                    {domain}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <div className="grid gap-1">
          <label htmlFor={ids.role} className={SETTINGS_LABEL}>
            Role for people who join this way
          </label>
          <select
            id={ids.role}
            className={`${SETTINGS_INPUT} max-w-48`}
            value={role}
            onChange={(event) => {
              const value = event.target.value;
              if (value === 'editor' || value === 'approver' || value === 'viewer') setRole(value);
              edited();
            }}
          >
            <option value="viewer">Viewer</option>
            <option value="approver">Approver</option>
            <option value="editor">Editor</option>
          </select>
        </div>
      </fieldset>
      {!locked && (
        <Button
          variant="primary"
          type="submit"
          className="justify-self-start"
          aria-disabled={save.isPending}
        >
          {save.isPending ? 'Saving...' : 'Save'}
        </Button>
      )}
      <p aria-live="polite" className="m-0">
        {status}
      </p>
    </form>
  );
}

function Sso(props: { sso: AccessPolicy['sso'] }): JSX.Element {
  const { sso } = props;
  return (
    <section className={SETTINGS_CARD} aria-label="Single sign-on">
      <h2 className="m-0 text-base">Single sign-on</h2>
      {sso.provider === 'none' ? (
        <p className="m-0">No SSO provider is set for this install.</p>
      ) : (
        <p className="m-0">
          OIDC through <span className="font-mono">{sso.issuer ?? 'the configured issuer'}</span>.{' '}
          {sso.enforced
            ? 'Members on matching domains must sign in with it.'
            : 'Members can also sign in with a password.'}
        </p>
      )}
    </section>
  );
}

/** Admin > Sign-in and access (REQ-729): who may join this install, and the SSO in force. */
export function AccessPolicyPage(props: { writable: boolean }): JSX.Element {
  const { policy } = useAccessPolicy();
  if (policy.isPending) return <Loading />;
  if (policy.isError) {
    if (policy.error instanceof ApiError && policy.error.status === 403)
      return <p>Only admins and owners can view the sign-in policy.</p>;
    return <ErrorBanner error={policy.error} onRetry={() => void policy.refetch()} />;
  }
  if (policy.data === null)
    return <p>Choosing who may join needs a newer Relay api. Until then, people join by invite.</p>;
  return (
    <div className="grid gap-3">
      <PolicyForm policy={policy.data} writable={props.writable} />
      <Sso sso={policy.data.sso} />
      {policy.data.updated_at !== null && (
        <p className="m-0 text-sm text-fg-muted">
          Last changed <Time value={policy.data.updated_at} />.
        </p>
      )}
    </div>
  );
}
