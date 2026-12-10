import type { GatewayKey, GatewayKeyInput } from '@relay/contract';
import { useCallback, useEffect, useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { budgetDollars, dollarsToMicros } from '../app/ai-settings.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { Time } from '../components/time.js';
import { useGatewayKeys } from '../hooks/use-ai-settings.js';
import { useCredentialNavigationGuard } from '../hooks/use-credential-navigation-guard.js';
import {
  isForbidden,
  refusal,
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

/** The gateway's own limits (MAX_ACTIVE_GATEWAY_KEYS and GatewayKeyInput in the contract). */
const MAX_ROUTES = 20;
const MAX_BUDGET_MICROS = 1_000_000_000_000n;
const ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
// eslint-disable-next-line no-control-regex -- the contract refuses C0, DEL and C1 controls
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Only the guard's fallback reads this: the page passes its own `busy` check.
const GATEWAY_KEY_MINT = { mutationKey: ['gateway-keys', 'mint'] } as const;

type Draft = { ok: true; input: GatewayKeyInput } | { ok: false; field: string; message: string };

/** The form's fields as the api's input, or the first field it would refuse and why. */
export function gatewayKeyDraft(fields: {
  label: string;
  routes: string;
  rpm: string;
  budget: string;
}): Draft {
  const label = fields.label.trim();
  if (label === '' || label.length > 100 || CONTROL.test(label))
    return { ok: false, field: 'label', message: 'Enter a label of 1 to 100 characters.' };
  const routes = fields.routes
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (routes.length === 0 || routes.length > MAX_ROUTES || !routes.every((r) => ROUTE.test(r)))
    return {
      ok: false,
      field: 'routes',
      message: `Enter 1 to ${String(MAX_ROUTES)} routes as connection/model, one per line.`,
    };
  if (new Set(routes).size !== routes.length)
    return { ok: false, field: 'routes', message: 'Each route may appear only once.' };
  const rpm = /^\d{1,5}$/.test(fields.rpm.trim()) ? Number(fields.rpm.trim()) : 0;
  if (rpm < 1 || rpm > 10_000)
    return { ok: false, field: 'rpm', message: 'Enter whole requests per minute, 1 to 10,000.' };
  const micros = dollarsToMicros(fields.budget);
  if (micros === null || BigInt(micros) > MAX_BUDGET_MICROS)
    return { ok: false, field: 'budget', message: 'Enter a monthly budget up to $1,000,000.' };
  return {
    ok: true,
    input: { label, routes, rpm_limit: rpm, monthly_budget_micros: micros },
  };
}

function MintForm(props: {
  mint: ReturnType<typeof useGatewayKeys>['mint'];
  onMinted: (key: string, label: string) => void;
  onSending: (sending: boolean) => void;
  focusTitle: boolean;
}): JSX.Element {
  const id = useId();
  const [status, setStatus] = useState('');
  const [invalid, setInvalid] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const { focusTitle, onSending } = props;
  useEffect(() => {
    if (focusTitle) title.current?.focus();
  }, [focusTitle]);
  useEffect(() => {
    onSending(sending);
  }, [onSending, sending]);

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (sending) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const text = (name: string): string => {
      const value = fields.get(name);
      return typeof value === 'string' ? value : '';
    };
    const draft = gatewayKeyDraft({
      label: text('label'),
      routes: text('routes'),
      rpm: text('rpm'),
      budget: text('budget'),
    });
    if (!draft.ok) {
      setInvalid(draft.field);
      setStatus(draft.message);
      const input = form.elements.namedItem(draft.field);
      if (input instanceof HTMLElement) input.focus();
      return;
    }
    setInvalid(null);
    setStatus('');
    setSending(true);
    try {
      const made = await props.mint(draft.input);
      form.reset();
      props.onMinted(made.key, made.label);
    } catch (error) {
      setStatus(
        `Could not mint the key. ${refusal(error, 'Check your connection and try again.')}`,
      );
    } finally {
      setSending(false);
    }
  }

  const field = (name: string) =>
    invalid === name ? { 'aria-invalid': true, 'aria-describedby': `${id}-status` } : {};
  return (
    <form
      aria-labelledby={`${id}-title`}
      className={SETTINGS_CARD}
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h3 id={`${id}-title`} ref={title} tabIndex={-1} className="m-0 text-base">
        Mint a gateway key
      </h3>
      <label className={SETTINGS_LABEL}>
        Label
        <input
          className={SETTINGS_INPUT}
          name="label"
          maxLength={100}
          autoComplete="off"
          required
          {...field('label')}
        />
      </label>
      <label className={SETTINGS_LABEL}>
        Routes, one per line
        <textarea
          className={`${SETTINGS_INPUT} min-h-20`}
          name="routes"
          autoComplete="off"
          placeholder="connection/model"
          required
          {...field('routes')}
        />
      </label>
      <label className={SETTINGS_LABEL}>
        Requests per minute
        <input
          className={SETTINGS_INPUT}
          name="rpm"
          inputMode="numeric"
          defaultValue="60"
          required
          {...field('rpm')}
        />
      </label>
      <label className={SETTINGS_LABEL}>
        Monthly budget (dollars)
        <input
          className={SETTINGS_INPUT}
          name="budget"
          inputMode="decimal"
          autoComplete="off"
          required
          {...field('budget')}
        />
      </label>
      <p className="m-0 text-sm text-fg-muted">
        Each route must be served by one of this workspace&apos;s enabled connections. To change a
        key&apos;s routes or limits, mint a new one and revoke the old.
      </p>
      <Button type="submit" className="justify-self-start" disabled={sending}>
        Mint key
      </Button>
      <p id={`${id}-status`} role="status" className="m-0 empty:hidden">
        {status}
      </p>
    </form>
  );
}

function Minted(props: { value: string; label: string; onDone: () => void }): JSX.Element {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section
      aria-labelledby="minted-gateway-key"
      className="grid gap-2 rounded-control border border-border-strong bg-surface p-3"
    >
      <h3
        id="minted-gateway-key"
        ref={heading}
        tabIndex={-1}
        aria-describedby="minted-gateway-key-warning"
        className="m-0 text-base"
      >
        Gateway key minted
      </h3>
      <p id="minted-gateway-key-warning" className="m-0">
        Copy the key for {props.label} into the app&apos;s secret store now. You can only see it
        here once.
      </p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code className="break-all">{props.value}</code>
        <CopyButton value={props.value} label="Copy gateway key" />
      </div>
      <Button className="justify-self-start" onClick={props.onDone}>
        Done
      </Button>
    </section>
  );
}

function KeyCard(props: {
  gatewayKey: GatewayKey;
  revoking: boolean;
  onRevoke: (key: GatewayKey, button: HTMLButtonElement) => void;
}): JSX.Element {
  const id = useId();
  const key = props.gatewayKey;
  return (
    <li>
      <article aria-labelledby={`${id}-title`} className={SETTINGS_CARD}>
        <h3 id={`${id}-title`} className="m-0 text-base">
          {key.label}
        </h3>
        <dl className="m-0 grid gap-1">
          <div>
            <dt className="text-fg-muted">Routes</dt>
            <dd className="m-0 font-mono">{key.routes.join(', ')}</dd>
          </div>
          <div>
            <dt className="text-fg-muted">Rate limit</dt>
            <dd className="m-0">{key.rpm_limit} per minute</dd>
          </div>
          <div>
            <dt className="text-fg-muted">Spent this month</dt>
            <dd className="m-0">
              {budgetDollars(key.spent_this_month_micros)} of{' '}
              {budgetDollars(key.monthly_budget_micros)}
            </dd>
          </div>
          <div>
            <dt className="text-fg-muted">Created</dt>
            <dd className="m-0">
              <Time value={key.created_at} />
            </dd>
          </div>
          {key.revoked_at !== null && (
            <div>
              <dt className="text-fg-muted">Revoked</dt>
              <dd className="m-0">
                <Time value={key.revoked_at} />
              </dd>
            </div>
          )}
        </dl>
        {key.revoked_at === null && (
          <Button
            variant="secondary"
            className="justify-self-start"
            disabled={props.revoking}
            onClick={(event) => {
              props.onRevoke(key, event.currentTarget);
            }}
          >
            Revoke <span className="sr-only">{key.label}</span>
          </Button>
        )}
      </article>
    </li>
  );
}

/**
 * Admin > AI > Gateway keys (REQ-423 part three): keys an app outside Relay uses to call the
 * gateway on this workspace's connections. The minted key lives only in this component's state.
 */
export function GatewayKeys(): JSX.Element {
  const { keys, mint, revoke, refresh } = useGatewayKeys();
  const [minted, setMinted] = useState<{ key: string; label: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);
  // Leaving while a mint is in flight or its key is on screen loses the only copy.
  const holding = useRef(false);
  useEffect(() => {
    holding.current = sending || minted !== null;
  }, [sending, minted]);
  const busy = useCallback(() => holding.current, []);
  const confirmLeaving = useCallback(
    () =>
      !holding.current ||
      window.confirm(
        "A gateway key is still being minted or hasn't been copied. If you leave now, you can't see it again. Leave anyway?",
      ),
    [],
  );
  useCredentialNavigationGuard(GATEWAY_KEY_MINT, confirmLeaving, busy);
  const [revoking, setRevoking] = useState<GatewayKey | null>(null);
  const [status, setStatus] = useState('');
  const statusId = useId();
  const returnTo = useRef<HTMLButtonElement | null>(null);
  // After a failed revoke, focus waits for the render that enables the button again: a
  // disabled button ignores focus(), and on a busy machine a frame can come first (#996).
  const refocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (revoke.isPending || refocus.current === null) return;
    refocus.current.focus();
    refocus.current = null;
  }, [revoke.isPending, status]);
  if (isForbidden(keys.error) || keys.data === undefined)
    return (
      <SettingsReadState
        query={keys}
        forbidden="Only admins and owners manage gateway keys."
        unavailable="Gateway keys are unavailable in this environment."
      />
    );
  return (
    <>
      {keys.isError && <SettingsReadState query={keys} />}
      {keys.data.length === 0 ? (
        <p className="m-0">No gateway keys yet.</p>
      ) : (
        <ul className="m-0 grid gap-2 p-0" role="list">
          {keys.data.map((key) => (
            <KeyCard
              key={key.id}
              gatewayKey={key}
              revoking={revoke.isPending}
              onRevoke={(chosen, button) => {
                returnTo.current = button;
                setStatus('');
                setRevoking(chosen);
              }}
            />
          ))}
        </ul>
      )}
      <p id={statusId} role="status" tabIndex={-1} className="m-0 empty:hidden">
        {status}
      </p>
      {minted !== null ? (
        <Minted
          value={minted.key}
          label={minted.label}
          onDone={() => {
            setMinted(null);
            setDone(true);
          }}
        />
      ) : (
        <MintForm
          mint={mint}
          focusTitle={done}
          onSending={setSending}
          onMinted={(key, label) => {
            setMinted({ key, label });
          }}
        />
      )}
      <ConfirmDialog
        copy={
          revoking === null
            ? null
            : {
                title: `Revoke ${revoking.label}?`,
                description:
                  "Calls with this key stop on their next request. A revoked key can't be restored; the app needs a new one.",
                confirm: 'Revoke',
                destructive: true,
              }
        }
        onCancel={() => {
          setRevoking(null);
          returnTo.current?.focus();
        }}
        onConfirm={() => {
          if (revoking === null) return;
          const { id, label } = revoking;
          const button = returnTo.current;
          setRevoking(null);
          const focusStatus = (): void => {
            requestAnimationFrame(() => {
              document.getElementById(statusId)?.focus();
            });
          };
          revoke.mutate(id, {
            onSuccess: () => {
              setStatus(`Revoked ${label}.`);
              focusStatus();
            },
            onError: (error) => {
              if (error instanceof ApiError && error.status === 404) {
                void refresh();
                setStatus(`${label} no longer exists.`);
                focusStatus();
                return;
              }
              setStatus(`Could not revoke ${label}. ${refusal(error, 'Try again.')}`);
              refocus.current = button;
            },
          });
        }}
      />
    </>
  );
}
