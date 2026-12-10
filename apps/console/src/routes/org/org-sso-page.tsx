import type { BreakGlassOwner, OrgSso, OrgSsoWrite, SsoJoinRole, SsoMfa } from '@relay/contract';
import { useId, useRef, useState, type JSX, type ReactNode, type SubmitEvent } from 'react';
import { ApiError } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ConfirmDialog, type ConfirmCopy } from '../../components/confirm-dialog.js';
import { CopyButton } from '../../components/copy-button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { Loading } from '../../components/loading.js';
import { Panel } from '../../components/panel.js';
import { Time } from '../../components/time.js';
import {
  currentOrgSlug,
  currentSpace,
  useActiveWorkspace,
  useMyOrgs,
  useOrgSso,
  type OrgSsoChange,
} from '../../hooks/use-org-settings.js';
import { refusal, SETTINGS_INPUT, SETTINGS_LABEL } from '../settings-controls.js';

const DOMAIN = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

const ROLE_LABELS: Record<SsoJoinRole, string> = {
  editor: 'Editor',
  approver: 'Approver',
  viewer: 'Viewer',
};

const MFA_LABELS: Record<SsoMfa, string> = {
  amr: 'Relay checks each sign-in for MFA from the provider.',
  idp: 'The provider enforces MFA.',
};

function ssoProviderName(sso: OrgSso): string {
  if (sso.provider === 'oidc') return 'OIDC';
  if (sso.provider === 'saml') return 'SAML';
  return 'the provider';
}

function domainProblem(domain: string): string | null {
  const cleaned = domain.trim().toLowerCase();
  if (cleaned === '') return 'Enter a domain like example.com.';
  if (cleaned.length > 253 || !DOMAIN.test(cleaned))
    return `${cleaned} isn't a domain like example.com.`;
  return null;
}

function apiMessage(error: unknown, fallback: string): string {
  return refusal(error, fallback);
}

function Summary({ sso }: { sso: OrgSso }): JSX.Element {
  return (
    <dl className="m-0 grid gap-2">
      <div>
        <dt className="text-fg-muted">Provider</dt>
        <dd className="m-0">
          {sso.provider === 'none' && 'None'}
          {sso.provider === 'oidc' && (
            <>
              OIDC with issuer <span className="font-mono">{sso.issuer}</span> and client ID{' '}
              <span className="font-mono">{sso.client_id}</span>
              {sso.secret_set ? '; secret stored' : ''}
            </>
          )}
          {sso.provider === 'saml' && sso.saml !== null && (
            <>
              SAML with entry point <span className="font-mono">{sso.saml.entry_point}</span> and
              IdP issuer <span className="font-mono">{sso.saml.idp_issuer}</span>
            </>
          )}
        </dd>
      </div>
      <div>
        <dt className="text-fg-muted">Role for new members</dt>
        <dd className="m-0">{ROLE_LABELS[sso.join_role]}</dd>
      </div>
      <div>
        <dt className="text-fg-muted">MFA mode</dt>
        <dd className="m-0">{MFA_LABELS[sso.mfa]}</dd>
      </div>
    </dl>
  );
}

function SamlServiceProvider({ sso }: { sso: OrgSso }): JSX.Element | null {
  if (sso.saml_sp === null) return null;
  return (
    <div
      className="grid gap-2 rounded-control border border-border p-3"
      aria-label="SAML service provider"
    >
      <p className="m-0 text-sm text-fg-muted">Give these values to the IdP.</p>
      <dl className="m-0 grid gap-2">
        <div>
          <dt className="text-fg-muted">Entity ID</dt>
          <dd className="m-0 flex min-w-0 items-center gap-1 font-mono text-sm wrap-anywhere">
            <span>{sso.saml_sp.entity_id}</span>
            <CopyButton value={sso.saml_sp.entity_id} label="Copy SAML entity ID" />
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">ACS URL</dt>
          <dd className="m-0 flex min-w-0 items-center gap-1 font-mono text-sm wrap-anywhere">
            <span>{sso.saml_sp.acs_url}</span>
            <CopyButton value={sso.saml_sp.acs_url} label="Copy SAML ACS URL" />
          </dd>
        </div>
      </dl>
    </div>
  );
}

function roleFromSelect(value: string): SsoJoinRole | null {
  if (value === 'editor' || value === 'approver' || value === 'viewer') return value;
  return null;
}

function mfaFromSelect(value: string): SsoMfa | null {
  if (value === 'amr' || value === 'idp') return value;
  return null;
}

type Protocol = 'oidc' | 'saml';

function ProviderForm({
  sso,
  saveProvider,
}: {
  sso: OrgSso;
  saveProvider: ReturnType<typeof useOrgSso>['saveProvider'];
}) {
  const [saving, setSaving] = useState(false);
  const ids = {
    protocol: useId(),
    issuer: useId(),
    clientId: useId(),
    secret: useId(),
    secretHint: useId(),
    entryPoint: useId(),
    idpIssuer: useId(),
    certs: useId(),
    role: useId(),
    mfa: useId(),
  };
  const [protocol, setProtocol] = useState<Protocol>(sso.provider === 'saml' ? 'saml' : 'oidc');
  const [issuer, setIssuer] = useState(sso.issuer ?? '');
  const [clientId, setClientId] = useState(sso.client_id ?? '');
  const [secret, setSecret] = useState('');
  const [entryPoint, setEntryPoint] = useState(sso.saml?.entry_point ?? '');
  const [idpIssuer, setIdpIssuer] = useState(sso.saml?.idp_issuer ?? '');
  const [certs, setCerts] = useState(sso.saml?.idp_certs ?? '');
  const [role, setRole] = useState<SsoJoinRole>(sso.join_role);
  const [mfa, setMfa] = useState<SsoMfa>(sso.mfa);
  const [status, setStatus] = useState('');

  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setStatus('');
    const base = { join_role: role, mfa };
    const body: OrgSsoWrite =
      protocol === 'oidc'
        ? {
            protocol: 'oidc',
            issuer: issuer.trim(),
            client_id: clientId.trim(),
            ...(secret === '' ? {} : { client_secret: secret }),
            ...base,
          }
        : {
            protocol: 'saml',
            entry_point: entryPoint.trim(),
            idp_issuer: idpIssuer.trim(),
            idp_certs: certs,
            ...base,
          };
    if (saving) return;
    setSaving(true);
    saveProvider(body)
      .then(() => {
        setSecret('');
        setStatus('Provider saved.');
      })
      .catch((error: unknown) => {
        setStatus(
          `Couldn't save provider. ${apiMessage(error, 'Check the fields and try again.')}`,
        );
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <form className="grid gap-3" noValidate onSubmit={submit} aria-label="Set SSO provider">
      <fieldset className="grid gap-2">
        <legend className="label-caps">Protocol</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={ids.protocol}
            checked={protocol === 'oidc'}
            onChange={() => {
              setProtocol('oidc');
              // A typed secret belongs to one provider; don't carry it into the other protocol.
              setSecret('');
              setStatus('');
            }}
          />
          OIDC
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={ids.protocol}
            checked={protocol === 'saml'}
            onChange={() => {
              setProtocol('saml');
              // A typed secret belongs to one provider; don't carry it into the other protocol.
              setSecret('');
              setStatus('');
            }}
          />
          SAML
        </label>
      </fieldset>
      {protocol === 'oidc' ? (
        <div className="grid gap-2">
          <label htmlFor={ids.issuer} className={SETTINGS_LABEL}>
            Issuer
          </label>
          <input
            id={ids.issuer}
            className={SETTINGS_INPUT}
            value={issuer}
            onChange={(event) => {
              setIssuer(event.currentTarget.value);
              setStatus('');
            }}
          />
          <label htmlFor={ids.clientId} className={SETTINGS_LABEL}>
            Client ID
          </label>
          <input
            id={ids.clientId}
            className={SETTINGS_INPUT}
            value={clientId}
            onChange={(event) => {
              setClientId(event.currentTarget.value);
              setStatus('');
            }}
          />
          <label htmlFor={ids.secret} className={SETTINGS_LABEL}>
            Client secret
          </label>
          <input
            id={ids.secret}
            type="password"
            autoComplete="new-password"
            className={SETTINGS_INPUT}
            value={secret}
            aria-describedby={sso.secret_set ? ids.secretHint : undefined}
            onChange={(event) => {
              setSecret(event.currentTarget.value);
              setStatus('');
            }}
          />
          {sso.secret_set && (
            <p id={ids.secretHint} className="m-0 text-sm text-fg-muted">
              Leave empty to keep the stored secret
            </p>
          )}
        </div>
      ) : (
        <div className="grid gap-2">
          <label htmlFor={ids.entryPoint} className={SETTINGS_LABEL}>
            Entry point
          </label>
          <input
            id={ids.entryPoint}
            className={SETTINGS_INPUT}
            value={entryPoint}
            onChange={(event) => {
              setEntryPoint(event.currentTarget.value);
              setStatus('');
            }}
          />
          <label htmlFor={ids.idpIssuer} className={SETTINGS_LABEL}>
            IdP issuer
          </label>
          <input
            id={ids.idpIssuer}
            className={SETTINGS_INPUT}
            value={idpIssuer}
            onChange={(event) => {
              setIdpIssuer(event.currentTarget.value);
              setStatus('');
            }}
          />
          <label htmlFor={ids.certs} className={SETTINGS_LABEL}>
            IdP certificates
          </label>
          <textarea
            id={ids.certs}
            className={`${SETTINGS_INPUT} min-h-24`}
            value={certs}
            onChange={(event) => {
              setCerts(event.currentTarget.value);
              setStatus('');
            }}
          />
        </div>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label htmlFor={ids.role} className={SETTINGS_LABEL}>
          Role for people who join this way
        </label>
        <select
          id={ids.role}
          className={SETTINGS_INPUT}
          value={role}
          onChange={(event) => {
            const next = roleFromSelect(event.currentTarget.value);
            if (next !== null) setRole(next);
            setStatus('');
          }}
        >
          <option value="viewer">Viewer</option>
          <option value="approver">Approver</option>
          <option value="editor">Editor</option>
        </select>
        <label htmlFor={ids.mfa} className={SETTINGS_LABEL}>
          MFA mode
        </label>
        <select
          id={ids.mfa}
          className={SETTINGS_INPUT}
          value={mfa}
          onChange={(event) => {
            const next = mfaFromSelect(event.currentTarget.value);
            if (next !== null) setMfa(next);
            setStatus('');
          }}
        >
          <option value="amr">Relay checks MFA</option>
          <option value="idp">Provider enforces MFA</option>
        </select>
      </div>
      <div>
        <Button type="submit" variant="primary" disabled={saving}>
          {saving ? 'Saving...' : 'Save provider'}
        </Button>
      </div>
      <p className="m-0" aria-live="polite">
        {status}
      </p>
    </form>
  );
}

function ProviderPanel({
  sso,
  owner,
  change,
  saveProvider,
  onConfirm,
}: {
  sso: OrgSso;
  owner: boolean;
  change: ReturnType<typeof useOrgSso>['change'];
  saveProvider: ReturnType<typeof useOrgSso>['saveProvider'];
  onConfirm: (copy: ConfirmCopy, action: OrgSsoChange) => void;
}): JSX.Element {
  const titleId = useId();
  return (
    <Panel titleId={titleId} title="Provider">
      <Summary sso={sso} />
      <SamlServiceProvider sso={sso} />
      {owner && <ProviderForm sso={sso} saveProvider={saveProvider} />}
      {owner && sso.provider !== 'none' && (
        <div>
          <Button
            variant="destructive"
            disabled={change.isPending}
            onClick={() => {
              onConfirm(
                {
                  title: 'Remove SSO provider?',
                  description:
                    'People can no longer sign in through this provider. Enforcement turns off when the provider is removed.',
                  confirm: 'Remove provider',
                  destructive: true,
                },
                { kind: 'remove-provider' },
              );
            }}
          >
            Remove provider
          </Button>
        </div>
      )}
    </Panel>
  );
}

function Chip({
  children,
  tone,
}: {
  children: ReactNode;
  tone: 'success' | 'waiting';
}): JSX.Element {
  const toneClass =
    tone === 'success'
      ? 'bg-success-subtle text-success-text'
      : 'bg-warning-subtle text-warning-text';
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${toneClass}`}>{children}</span>
  );
}

function DomainRow({
  domain,
  owner,
  lastVerified,
  change,
  onConfirm,
}: {
  domain: OrgSso['domains'][number];
  owner: boolean;
  lastVerified: boolean;
  change: ReturnType<typeof useOrgSso>['change'];
  onConfirm: (copy: ConfirmCopy, action: OrgSsoChange) => void;
}): JSX.Element {
  const [verifyError, setVerifyError] = useState('');
  const verify = (): void => {
    setVerifyError('');
    change.mutate(
      { kind: 'verify-domain', domain: domain.domain },
      {
        onError: (error) => {
          if (error instanceof ApiError && error.status === 409 && error.code === 'domain_taken') {
            setVerifyError('Another organization has already verified this domain.');
          } else {
            setVerifyError(apiMessage(error, 'TXT record could not be verified.'));
          }
        },
      },
    );
  };
  return (
    <li className="grid gap-2 rounded-control border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono">{domain.domain}</span>
        {domain.verified ? (
          <Chip tone="success">
            Verified <Time value={domain.verified_at} />
          </Chip>
        ) : (
          <Chip tone="waiting">Waiting for DNS</Chip>
        )}
      </div>
      {!domain.verified && (
        <div className="grid gap-2 text-sm">
          <p className="m-0">Add this TXT record at your DNS host, then verify.</p>
          <dl className="m-0 grid gap-1">
            <div>
              <dt className="text-fg-muted">TXT name</dt>
              <dd className="m-0 flex items-center gap-1 font-mono wrap-anywhere">
                <span>{domain.txt_name}</span>
                <CopyButton value={domain.txt_name} label={`Copy TXT name for ${domain.domain}`} />
              </dd>
            </div>
            <div>
              <dt className="text-fg-muted">TXT value</dt>
              <dd className="m-0 flex items-center gap-1 font-mono wrap-anywhere">
                <span>{domain.txt_value}</span>
                <CopyButton
                  value={domain.txt_value}
                  label={`Copy TXT value for ${domain.domain}`}
                />
              </dd>
            </div>
          </dl>
          {verifyError !== '' && <p className="m-0 text-danger-text">{verifyError}</p>}
        </div>
      )}
      {owner && (
        <div className="flex flex-wrap gap-2">
          {!domain.verified && (
            <Button variant="secondary" disabled={change.isPending} onClick={verify}>
              {change.isPending ? 'Verifying...' : `Verify ${domain.domain}`}
            </Button>
          )}
          <Button
            variant="secondary"
            disabled={change.isPending}
            onClick={() => {
              onConfirm(
                {
                  title: `Remove ${domain.domain}?`,
                  description: lastVerified
                    ? 'This is the last verified domain. Removing it turns enforcement off.'
                    : 'Relay stops checking this DNS challenge for the organization.',
                  confirm: 'Remove domain',
                  destructive: true,
                },
                { kind: 'remove-domain', domain: domain.domain },
              );
            }}
          >
            Remove<span className="sr-only"> {domain.domain}</span>
          </Button>
        </div>
      )}
    </li>
  );
}

function AddDomainForm({
  change,
}: {
  change: ReturnType<typeof useOrgSso>['change'];
}): JSX.Element {
  const id = useId();
  const [domain, setDomain] = useState('');
  const [tried, setTried] = useState(false);
  const [status, setStatus] = useState('');
  const problem = tried ? domainProblem(domain) : null;
  return (
    <form
      className="grid gap-2"
      noValidate
      aria-label="Add SSO domain"
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        const cleaned = domain.trim().toLowerCase();
        if (domainProblem(domain) !== null) {
          document.getElementById(id)?.focus();
          return;
        }
        setStatus('');
        change.mutate(
          { kind: 'add-domain', domain: cleaned },
          {
            onSuccess: () => {
              setDomain('');
              setTried(false);
              setStatus('Domain added.');
            },
            onError: (error) => {
              setStatus(`Couldn't add domain. ${apiMessage(error, 'Try again.')}`);
            },
          },
        );
      }}
    >
      <label htmlFor={id} className={SETTINGS_LABEL}>
        Add domain
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={id}
          className={SETTINGS_INPUT}
          value={domain}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-hint`}
          onChange={(event) => {
            setDomain(event.currentTarget.value);
            setStatus('');
          }}
        />
        <Button type="submit" variant="primary" disabled={change.isPending}>
          Add domain
        </Button>
      </div>
      <p
        id={`${id}-hint`}
        className={`m-0 text-sm ${problem === null ? 'text-fg-muted' : 'text-danger-text'}`}
      >
        {problem ?? '20 domains at most.'}
      </p>
      <p className="m-0" aria-live="polite">
        {status}
      </p>
    </form>
  );
}

function DomainsPanel({
  sso,
  owner,
  change,
  onConfirm,
}: {
  sso: OrgSso;
  owner: boolean;
  change: ReturnType<typeof useOrgSso>['change'];
  onConfirm: (copy: ConfirmCopy, action: OrgSsoChange) => void;
}): JSX.Element {
  const titleId = useId();
  const verifiedCount = sso.domains.filter((domain) => domain.verified).length;
  return (
    <Panel titleId={titleId} title="Domains">
      {sso.domains.length === 0 ? (
        <p className="m-0">No domains have been added.</p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0">
          {sso.domains.map((domain) => (
            <DomainRow
              key={domain.domain}
              domain={domain}
              owner={owner}
              lastVerified={domain.verified && verifiedCount === 1}
              change={change}
              onConfirm={onConfirm}
            />
          ))}
        </ul>
      )}
      {owner && sso.domains.length < 20 ? (
        <AddDomainForm change={change} />
      ) : (
        <p className="m-0 text-sm text-fg-muted">20 domains at most.</p>
      )}
    </Panel>
  );
}

function ownerName(owner: BreakGlassOwner): string {
  return owner.display_name ?? owner.email;
}

/** What still keeps an owner from signing in without the provider (REQ-736 part four). */
function ownerGap(owner: BreakGlassOwner): string {
  const missing = [
    ...(owner.has_password ? [] : ['a password']),
    ...(owner.has_totp ? [] : ['an authenticator app']),
  ];
  if (missing.length > 0) return `Needs ${missing.join(' and ')}.`;
  // Password and app are set, so the api's other checks failed: unverified email, a disabled
  // account, or another org already enforcing SSO on this address.
  return 'Needs a verified email on an active account that no other org holds to SSO.';
}

function BreakGlassOwners({ owners }: { owners: BreakGlassOwner[] }): JSX.Element {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="grid gap-2">
      <h3 id={headingId} className="m-0 text-sm font-semibold">
        Break-glass owners
      </h3>
      <p className="m-0 text-sm text-fg-muted">
        If the provider fails, a ready owner can still sign in with a password and an authenticator
        code. Owners set these up on <a href="#/settings/account">their Account page</a>.
      </p>
      <ul className="m-0 grid list-none gap-2 p-0">
        {owners.map((owner) => (
          <li
            key={owner.user_id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border p-2"
          >
            <span className="grid">
              <span>{ownerName(owner)}</span>
              {owner.display_name !== null && (
                <span className="text-sm text-fg-muted">{owner.email}</span>
              )}
              {!owner.ready && <span className="text-sm text-fg-muted">{ownerGap(owner)}</span>}
            </span>
            {owner.ready ? (
              <Chip tone="success">Ready</Chip>
            ) : (
              <Chip tone="waiting">Not ready</Chip>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function EnforcePanel({
  sso,
  owner,
  change,
  onConfirm,
}: {
  sso: OrgSso;
  owner: boolean;
  change: ReturnType<typeof useOrgSso>['change'];
  onConfirm: (copy: ConfirmCopy, action: OrgSsoChange) => void;
}): JSX.Element {
  const titleId = useId();
  const providerSet = sso.provider !== 'none';
  const verified = sso.domains.filter((domain) => domain.verified).map((domain) => domain.domain);
  const ready = sso.break_glass.filter((owner) => owner.ready);
  const canEnforce = providerSet && verified.length > 0 && ready.length > 0;
  let disabledReason = '';
  if (!providerSet) disabledReason = 'Set a provider before enforcing SSO.';
  else if (verified.length === 0) disabledReason = 'Add and verify a domain before enforcing SSO.';
  else if (ready.length === 0)
    disabledReason =
      'Before enforcing SSO, an owner needs a password, an authenticator app and a verified email.';
  const confirmOn = (): void => {
    const domains = verified.join(', ');
    onConfirm(
      {
        title: 'Enforce SSO?',
        description: `People with an address in ${domains} must sign in through ${ssoProviderName(sso)}. Their passwords, password resets and Google or GitHub sign-in stop working for those addresses. If the provider fails, ${ready.map(ownerName).join(', ')} can still sign in with a password and an authenticator code.`,
        confirm: 'Enforce SSO',
      },
      { kind: 'set-enforced', enforced: true },
    );
  };
  const confirmOff = (): void => {
    onConfirm(
      {
        title: 'Turn off SSO enforcement?',
        description:
          'People in verified domains can use passwords and other sign-in methods again after enforcement is off.',
        confirm: 'Turn off enforcement',
      },
      { kind: 'set-enforced', enforced: false },
    );
  };
  return (
    <Panel titleId={titleId} title="Enforce SSO">
      <p className="m-0">
        Enforcement is <strong>{sso.enforced ? 'On' : 'Off'}</strong>.
      </p>
      {sso.enforced && ready.length === 0 && (
        <p className="m-0 text-warning-text">
          No owner is ready to sign in if the provider fails. Set up a password and an authenticator
          app for an owner now.
        </p>
      )}
      {sso.break_glass.length > 0 && <BreakGlassOwners owners={sso.break_glass} />}
      {!sso.enforced && disabledReason !== '' && (
        <p className="m-0 text-sm text-fg-muted">{disabledReason}</p>
      )}
      {owner && (
        <div>
          {sso.enforced ? (
            <Button variant="secondary" disabled={change.isPending} onClick={confirmOff}>
              Turn off enforcement
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!canEnforce || change.isPending}
              onClick={confirmOn}
            >
              Enforce SSO
            </Button>
          )}
        </div>
      )}
      {change.error !== null && confirmedKinds.has(change.variables.kind) && (
        <ErrorBanner error={change.error} />
      )}
    </Panel>
  );
}

// Verify and add show their own errors beside the field; only confirmed actions land here.
const confirmedKinds = new Set<OrgSsoChange['kind']>([
  'set-enforced',
  'remove-domain',
  'remove-provider',
]);

function runConfirmed(change: ReturnType<typeof useOrgSso>['change'], action: OrgSsoChange): void {
  change.mutate(action);
}

/** Admin > Access > Single sign-on (REQ-736): provider, domains and enforcement for the org. */
export function OrgSsoPage(): JSX.Element {
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const slug = orgs.data ? currentOrgSlug(orgs.data, active) : null;
  const current = orgs.data ? currentSpace(orgs.data, active) : null;
  const ownerOrg = orgs.data?.orgs.find((org) => org.slug === slug) ?? current?.org ?? null;
  const owner = ownerOrg?.role === 'owner';
  const { sso, change, saveProvider } = useOrgSso(slug, true);
  const [confirm, setConfirm] = useState<{ copy: ConfirmCopy; action: OrgSsoChange } | null>(null);
  const top = useRef<HTMLDivElement>(null);

  if (orgs.isPending) return <Loading />;
  if (orgs.isError) return <ErrorBanner error={orgs.error} onRetry={() => void orgs.refetch()} />;
  if (orgs.data === null || slug === null) return <p>Single sign-on needs an organization.</p>;
  if (sso.isPending) return <Loading />;
  if (sso.error instanceof ApiError && sso.error.status === 403)
    return <p>Only org owners and admins can see single sign-on.</p>;
  if (sso.isError) return <ErrorBanner error={sso.error} onRetry={() => void sso.refetch()} />;

  const ask = (copy: ConfirmCopy, action: OrgSsoChange): void => {
    setConfirm({ copy, action });
  };

  return (
    <div ref={top} className="grid gap-3">
      {!owner && <p className="m-0">Only org owners can change single sign-on.</p>}
      <ProviderPanel
        sso={sso.data}
        owner={owner}
        change={change}
        saveProvider={saveProvider}
        onConfirm={ask}
      />
      <DomainsPanel sso={sso.data} owner={owner} change={change} onConfirm={ask} />
      <EnforcePanel sso={sso.data} owner={owner} change={change} onConfirm={ask} />
      <ConfirmDialog
        copy={confirm?.copy ?? null}
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          if (confirm !== null) runConfirmed(change, confirm.action);
          setConfirm(null);
          top.current?.focus();
        }}
      />
    </div>
  );
}
