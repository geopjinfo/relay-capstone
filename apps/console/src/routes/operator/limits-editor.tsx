import type { OperatorOrg } from '@relay/contract';
import { useId, useRef, useState, type JSX } from 'react';
import {
  draftFrom,
  draftOf,
  formatLimit,
  LIMIT_SPECS,
  parseLimits,
  type LimitKey,
  type LimitMode,
  type LimitsDraft,
} from '../../app/operator-limits.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { useToast } from '../../components/toaster.js';
import { useOperatorChange } from '../../hooks/use-operator.js';

const CONTROL = 'min-h-8 rounded-control border border-border-strong bg-surface px-2';

const MODES: Record<LimitMode, string> = {
  plan: 'Plan’s limit',
  none: 'No limit',
  set: 'Set to',
};

/** Each limit: the plan's, the override and the one in force (REQ-780). */
function LimitsTable(props: { org: OperatorOrg }): JSX.Element {
  const { org } = props;
  return (
    <div className="table-scroll" role="region" aria-label="Limits by source" tabIndex={0}>
      <table className="w-full border-collapse text-left">
        <thead>
          <tr>
            <th scope="col">Limit</th>
            <th scope="col">Plan</th>
            <th scope="col">Override</th>
            <th scope="col">In force</th>
          </tr>
        </thead>
        <tbody>
          {LIMIT_SPECS.map(({ key, label }) => (
            <tr key={key} className="border-t border-border">
              <th scope="row" className="py-1 pr-3 font-normal">
                {label}
              </th>
              <td className="py-1 pr-3 font-mono">{formatLimit(org.plan_limits?.[key])}</td>
              <td className="py-1 pr-3 font-mono">{formatLimit(org.limits_override?.[key])}</td>
              <td className="py-1 font-mono">{formatLimit(org.effective_limits?.[key])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The limits override (REQ-780): per key, keep the plan's limit, lift it, or set a number. The
 * checks are the contract's, so a value the api would refuse never leaves the page.
 */
export function LimitsSection(props: { org: OperatorOrg }): JSX.Element {
  const { org } = props;
  const change = useOperatorChange(org.id);
  const toast = useToast();
  const baseId = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  const [errors, setErrors] = useState<Partial<Record<LimitKey, string>>>({});
  const fieldId = (key: LimitKey): string => `${baseId}-${key}`;

  const finish = (message: string): void => {
    setDraft(null);
    setErrors({});
    toast({ title: message, tone: 'success' });
    // The form unmounts; focus goes back to the button that opened it.
    requestAnimationFrame(() => editButton.current?.focus());
  };

  const save = (body: LimitsDraft | null): void => {
    if (body === null) {
      change.mutate(
        { kind: 'limits', limits: null },
        {
          onSuccess: () => {
            finish('Override cleared.');
          },
        },
      );
      return;
    }
    const parsed = parseLimits(body);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      const first = LIMIT_SPECS.find(({ key }) => parsed.errors[key] !== undefined);
      if (first !== undefined) document.getElementById(fieldId(first.key))?.focus();
      return;
    }
    setErrors({});
    change.mutate(
      { kind: 'limits', limits: parsed.limits },
      {
        onSuccess: () => {
          finish('Limits saved.');
        },
      },
    );
  };

  return (
    <section aria-labelledby={`${baseId}-title`} className="grid gap-2">
      <h2 id={`${baseId}-title`} className="m-0 text-base">
        Limits
      </h2>
      <LimitsTable org={org} />
      {org.plan_key === null ? (
        <p className="m-0 text-fg-muted">
          This organization has no plan yet, so there is nothing to override.
        </p>
      ) : draft === null ? (
        <div>
          <Button
            ref={editButton}
            variant="secondary"
            onClick={() => {
              change.reset();
              setDraft(draftFrom(org.limits_override));
            }}
          >
            Edit override
          </Button>
        </div>
      ) : (
        <form
          noValidate
          aria-label="Limits override"
          className="grid gap-3 rounded-control border border-border bg-surface p-3"
          onSubmit={(e) => {
            e.preventDefault();
            save(draft);
          }}
        >
          <p className="m-0 text-sm text-fg-muted">
            A limit set here wins over the plan&apos;s and survives plan changes from billing.
          </p>
          {LIMIT_SPECS.map((spec) => {
            const entry = draftOf(draft, spec.key);
            const error = errors[spec.key];
            const id = fieldId(spec.key);
            return (
              <fieldset key={spec.key} className="m-0 grid gap-1 border-0 p-0">
                <legend className="text-sm font-medium">{spec.label}</legend>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label={`${spec.label}: source`}
                    className={CONTROL}
                    value={entry.mode}
                    onChange={(e) => {
                      const mode = e.currentTarget.value;
                      if (mode !== 'plan' && mode !== 'none' && mode !== 'set') return;
                      setDraft({ ...draft, [spec.key]: { ...entry, mode } });
                    }}
                  >
                    {Object.entries(MODES).map(([mode, label]) => (
                      <option key={mode} value={mode}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {entry.mode === 'set' && (
                    <input
                      id={id}
                      aria-label={`${spec.label}: value`}
                      inputMode="numeric"
                      className={CONTROL}
                      value={entry.value}
                      aria-invalid={error !== undefined}
                      aria-describedby={error === undefined ? undefined : `${id}-error`}
                      onChange={(e) => {
                        setDraft({
                          ...draft,
                          [spec.key]: { ...entry, value: e.currentTarget.value },
                        });
                      }}
                    />
                  )}
                </div>
                {error !== undefined && entry.mode === 'set' && (
                  <p id={`${id}-error`} className="m-0 text-sm text-danger-text">
                    {error}
                  </p>
                )}
              </fieldset>
            );
          })}
          {change.error !== null && <ErrorBanner error={change.error} />}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="primary" disabled={change.isPending}>
              Save override
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={change.isPending || org.limits_override === null}
              onClick={() => {
                save(null);
              }}
            >
              Clear override
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setDraft(null);
                setErrors({});
                requestAnimationFrame(() => editButton.current?.focus());
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
