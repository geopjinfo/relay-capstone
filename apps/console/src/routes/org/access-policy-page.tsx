import type {
  AccessDomainStatus,
  AccessPolicy,
  AccessPolicyWrite,
  JoinMode,
} from '@relay/contract';
import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Time } from '../../components/time.js';
import {
  currentSpace,
  useAccessPolicy,
  useActiveWorkspace,
  useMyOrgs,
} from '../../hooks/use-org-settings.js';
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

/** A saved domain's standing in words; single mode needs no proof, so it shows nothing. */
const DOMAIN_STATE: Record<AccessDomainStatus['state'], string | null> = {
  verified: 'Verified',
  pending: 'Waiting for DNS',
  unclaimed: 'Not claimed',
  not_needed: null,
};

/**
 * What still stands between a saved domain and people joining through it (REQ-729, D-2441): a
 * pending domain's TXT record, or for an unclaimed one, where to claim it.
 */
function DomainSteps(props: { status: readonly AccessDomainStatus[] }): JSX.Element | null {
  const open = props.status.filter((d) => d.state === 'pending' || d.state === 'unclaimed');
  if (open.length === 0) return null;
  return (
    <section className={SETTINGS_CARD} aria-labelledby="access-domain-steps">
      <h2 id="access-domain-steps" className="m-0 text-base">
        Domains not proved yet
      </h2>
      <p className="m-0 text-sm text-fg-muted">
        People on these domains can&apos;t join until the organization proves it owns them.
      </p>
      <ul className="m-0 grid list-none gap-2 p-0">
        {open.map((d) =>
          d.state === 'pending' && d.txt_name !== null && d.txt_value !== null ? (
            <li key={d.domain} className="grid gap-1">
              <span className="font-mono">{d.domain}</span>
              <span className="text-sm">
                Add a TXT record named <code className="break-all">{d.txt_name}</code> with the
                value <code className="break-all">{d.txt_value}</code>, then verify it under Single
                sign-on.
              </span>
            </li>
          ) : (
            <li key={d.domain} className="grid gap-1">
              <span className="font-mono">{d.domain}</span>
              <span className="text-sm">
                Add it under Single sign-on, publish the TXT record it gives, and verify it there.
              </span>
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

function PolicyForm(props: {
  policy: AccessPolicy;
  writable: boolean;
  orgSlug: string | null;
}): JSX.Element {
  const { save } = useAccessPolicy(props.orgSlug);
  // An org can't open itself to anyone on the internet; only an install can (the api says 400).
  const modes = props.orgSlug === null ? MODES : MODES.filter((m) => m.mode !== 'anyone');
  const saved = new Map(props.policy.domain_status.map((d) => [d.domain, d.state] as const));
  const ids = { domains: useId(), role: useId(), hint: useId(), problem: useId() };
  const domainsInput = useRef<HTMLTextAreaElement>(null);
  // An org saved as 'anyone' before the api refused it starts on invite only, which saving keeps.
  const legacyAnyone = props.orgSlug !== null && props.policy.mode === 'anyone';
  const [mode, setMode] = useState<JoinMode>(legacyAnyone ? 'invite_only' : props.policy.mode);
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
      {legacyAnyone && (
        <p role="note">
          This organization was set to let anyone join, which an organization can&apos;t do. It
          shows as invite only; save to keep that, or pick allowed domains.
        </p>
      )}
      <fieldset className={SETTINGS_CARD} disabled={locked}>
        <legend className="label-caps">Who may join</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {modes.map((m) => (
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
                {domainsPreview.domains.map((domain) => {
                  const state = saved.get(domain);
                  const label = state === undefined ? null : DOMAIN_STATE[state];
                  return (
                    <li
                      key={domain}
                      className="list-none rounded-control border border-border px-2 py-0.5 font-mono text-sm"
                    >
                      {domain}
                      {label !== null && (
                        <span
                          className={`ml-2 font-sans text-xs ${state === 'verified' ? 'text-success-text' : 'text-warning-text'}`}
                        >
                          {label}
                        </span>
                      )}
                    </li>
                  );
                })}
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
        <p className="m-0">No SSO provider is set.</p>
      ) : (
        <p className="m-0">
          {sso.provider === 'saml' ? 'SAML' : 'OIDC'} through{' '}
          <span className="font-mono">{sso.issuer ?? 'the configured issuer'}</span>.{' '}
          {sso.enforced
            ? 'Members on matching domains must sign in with it.'
            : 'Members can also sign in with a password.'}
        </p>
      )}
    </section>
  );
}

function PolicyView(props: {
  orgSlug: string | null;
  writable: boolean;
  forbidden: string;
}): JSX.Element {
  const { policy } = useAccessPolicy(props.orgSlug);
  if (policy.isPending) return <Loading />;
  if (policy.isError) {
    if (policy.error instanceof ApiError && policy.error.status === 403)
      return <p>{props.forbidden}</p>;
    return <ErrorBanner error={policy.error} onRetry={() => void policy.refetch()} />;
  }
  if (policy.data === null)
    return <p>Choosing who may join needs a newer Relay api. Until then, people join by invite.</p>;
  return (
    <div className="grid gap-3">
      <PolicyForm policy={policy.data} writable={props.writable} orgSlug={props.orgSlug} />
      <DomainSteps status={policy.data.domain_status} />
      <Sso sso={policy.data.sso} />
      {policy.data.updated_at !== null && (
        <p className="m-0 text-sm text-fg-muted">
          Last changed <Time value={policy.data.updated_at} />.
        </p>
      )}
    </div>
  );
}

/** Multi mode: the shown workspace's org; only its owners and admins may change the policy. */
function OrgPolicy(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  if (orgs.isPending) return <Loading />;
  if (orgs.isError) return <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />;
  const here = orgs.data ? currentSpace(orgs.data, active) : null;
  if (here === null) return <p>Open a workspace to see its organization&apos;s sign-in policy.</p>;
  const forbidden = 'Only org owners and admins can view who may join.';
  // Members never read the policy, so its domains and DNS challenges stay with the admins.
  if (here.org.role !== 'owner' && here.org.role !== 'admin') return <p>{forbidden}</p>;
  // Keyed on the org, so a draft typed for one org can't be saved against the next.
  return <PolicyView key={here.org.id} orgSlug={here.org.slug} writable forbidden={forbidden} />;
}

/**
 * Admin > Sign-in and access (REQ-729): who may join, and the SSO in force. Single mode shows the
 * install's policy; multi mode the current org's (D-2441).
 */
export function AccessPolicyPage(props: { writable: boolean; multi?: boolean }): JSX.Element {
  if (props.multi === true) return <OrgPolicy />;
  return (
    <PolicyView
      orgSlug={null}
      writable={props.writable}
      forbidden="Only admins and owners can view the sign-in policy."
    />
  );
}
