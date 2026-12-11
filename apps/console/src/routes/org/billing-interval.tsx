import type { BillingInterval, BillingPreview, BillingPrice } from '@relay/contract';
import { useId, useRef, type JSX } from 'react';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { useIntervalChange } from '../../hooks/use-billing.js';

const ORDER: readonly BillingInterval[] = ['month', 'year'];
const NAME: Record<BillingInterval, string> = { month: 'Monthly', year: 'Yearly' };
const PER: Record<BillingInterval, string> = { month: 'a month', year: 'a year' };

/** Stripe amounts are in the currency's smallest unit; Intl knows how many digits that is. */
export function money(amount: number, currency: string): string {
  const format = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency.toUpperCase(),
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
  return format.format(amount / 10 ** digits);
}

/** Whole percent a year saves against twelve months, or null when it saves nothing. */
export function yearlySaving(prices: readonly BillingPrice[]): number | null {
  const month = prices.find((p) => p.interval === 'month');
  const year = prices.find((p) => p.interval === 'year');
  if (month === undefined || year === undefined || month.currency !== year.currency) return null;
  const saving = Math.round((1 - year.amount / (month.amount * 12)) * 100);
  return saving > 0 ? saving : null;
}

/** The one line that says what switching does to the bill, from the api's preview. */
export function previewLine(preview: BillingPreview, from: BillingInterval): string {
  // The api sends credit as zero or less; a stray positive value shows as no credit.
  const credit = Math.max(0, -preview.credit);
  const unused = `the unused part of this ${from === 'month' ? 'month' : 'year'}`;
  if (preview.amount_due < 0) {
    const left = `Switching now leaves ${money(-preview.amount_due, preview.currency)} as credit toward the next invoices`;
    return credit > 0
      ? `${left}, after ${money(credit, preview.currency)} back for ${unused}.`
      : `${left}.`;
  }
  const due = `Switching now charges ${money(preview.amount_due, preview.currency)} today`;
  return credit > 0
    ? `${due}, after ${money(credit, preview.currency)} back for ${unused}.`
    : `${due}.`;
}

/** Monthly or yearly, each with its price (REQ-771). Shown only when both are offered. */
export function IntervalPicker(props: {
  prices: readonly BillingPrice[];
  value: BillingInterval;
  current: BillingInterval | null;
  disabled: boolean;
  onChange: (interval: BillingInterval) => void;
}): JSX.Element {
  const name = useId();
  const saving = yearlySaving(props.prices);
  const offered = ORDER.flatMap((i) => props.prices.filter((p) => p.interval === i));
  return (
    <fieldset className="m-0 grid gap-2 border-0 p-0" disabled={props.disabled}>
      <legend className="label-caps">Billing interval</legend>
      <div className="flex flex-wrap gap-2">
        {offered.map((price) => (
          <label
            key={price.interval}
            className="flex cursor-pointer items-center gap-2 rounded-control border border-border-strong px-3 py-2 has-[:checked]:border-accent has-[:checked]:bg-accent-subtle"
          >
            <input
              type="radio"
              name={name}
              checked={props.value === price.interval}
              onChange={() => {
                props.onChange(price.interval);
              }}
            />
            <span>
              {NAME[price.interval]}, {money(price.amount, price.currency)} {PER[price.interval]}
              {price.interval === 'year' && saving !== null && ` (saves ${String(saving)}%)`}
              {props.current === price.interval && ' (current)'}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * The live plan's interval switch: picking the other interval reads what it would charge now,
 * and only the button under that line applies it, at the previewed proration time.
 */
export function IntervalSwitch(props: {
  prices: readonly BillingPrice[];
  current: BillingInterval;
  disabled: boolean;
  onSwitched: (interval: BillingInterval) => void;
}): JSX.Element {
  const { preview, change } = useIntervalChange();
  // Set in the click itself: `disabled` only lands after a render, and a second click before
  // then would send the same change twice.
  const applying = useRef(false);
  const chosen = preview.variables ?? props.current;
  const busy = props.disabled || preview.isPending || change.isPending;
  const pick = (interval: BillingInterval): void => {
    change.reset();
    if (interval === props.current) preview.reset();
    else preview.mutate(interval);
  };
  const shown = chosen !== props.current ? preview.data : undefined;
  return (
    <div className="grid gap-2">
      <IntervalPicker
        prices={props.prices}
        value={chosen}
        current={props.current}
        disabled={busy}
        onChange={pick}
      />
      {preview.isPending && <p className="m-0 text-sm">Checking what switching costs...</p>}
      {shown !== undefined && shown.proration_date !== null && (
        <div className="grid gap-2">
          <p className="m-0" role="status">
            {previewLine(shown, props.current)}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => {
                const prorationDate = shown.proration_date;
                if (prorationDate === null || applying.current) return;
                applying.current = true;
                change.mutate(
                  { interval: chosen, prorationDate },
                  {
                    onSettled: () => {
                      applying.current = false;
                    },
                    onSuccess: () => {
                      preview.reset();
                      props.onSwitched(chosen);
                    },
                    onError: () => {
                      // A stale or refused preview can't be applied again; the next pick reads afresh.
                      preview.reset();
                    },
                  },
                );
              }}
            >
              Switch to {NAME[chosen].toLowerCase()} billing
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                pick(props.current);
              }}
            >
              Keep {NAME[props.current].toLowerCase()}
            </Button>
          </div>
        </div>
      )}
      {preview.error !== null && <ErrorBanner error={preview.error} />}
      {change.error !== null && <ErrorBanner error={change.error} />}
    </div>
  );
}
