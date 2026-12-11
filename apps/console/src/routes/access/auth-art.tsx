import type { JSX } from 'react';

type TraceStep = {
  type: string;
  name: string;
  /** Literal classes, so Tailwind sees them: where the bar starts and how long it runs. */
  bar: string;
  tone: 'trigger' | 'ai' | 'condition' | 'approval' | 'stripe' | 'email';
};

const STEPS: readonly TraceStep[] = [
  { type: 'TRIGGER', name: 'New refund request', bar: 'left-0 w-[2%]', tone: 'trigger' },
  { type: 'AI', name: 'Check refund policy', bar: 'left-[2%] w-[5%]', tone: 'ai' },
  { type: 'CONDITION', name: 'Is it over $200?', bar: 'left-[7%] w-[1%]', tone: 'condition' },
  { type: 'APPROVAL', name: 'Ask finance to approve', bar: 'left-[8%] w-[54%]', tone: 'approval' },
  { type: 'STRIPE', name: 'Refund in Stripe', bar: 'left-[62%] w-[31%]', tone: 'stripe' },
  { type: 'EMAIL', name: 'Email the customer', bar: 'left-[94%] w-[6%]', tone: 'email' },
];

function tileClass(tone: TraceStep['tone']): string {
  switch (tone) {
    case 'approval':
      return 'border-warning-solid bg-warning-subtle text-warning-text';
    case 'condition':
      return 'border-accent bg-subtle text-accent';
    case 'ai':
      return 'border-success-solid bg-success-subtle text-success-text';
    case 'stripe':
      return 'border-primary bg-subtle text-primary';
    case 'email':
      return 'border-danger-solid bg-danger-subtle text-danger-text';
    case 'trigger':
      return 'border-border-strong bg-subtle text-fg';
  }
}

function barClass(tone: TraceStep['tone']): string {
  return tone === 'approval' ? 'bg-warning-solid' : 'bg-accent';
}

export function AuthArt(props: { signup?: boolean }): JSX.Element {
  return (
    <aside
      data-auth-art
      aria-hidden="true"
      className="relative hidden min-h-dvh overflow-hidden border-l border-border bg-bg dot-grid lg:block"
    >
      <div className="absolute inset-x-[clamp(2rem,6vw,5rem)] top-[13vh] grid gap-7">
        <p className="m-0 font-mono text-[11px] leading-none font-medium tracking-[0.06em] text-fg-subtle">
          LIVE TRACE · RUN C21F09AA · REFUND $340.00
        </p>
        <div className="grid gap-4">
          {STEPS.map((step, index) => (
            <div
              key={step.type}
              className="grid grid-cols-[minmax(12rem,15rem)_minmax(0,1fr)] items-center gap-5"
            >
              <div className="grid min-w-0 grid-cols-[26px_minmax(0,1fr)] items-center gap-3">
                <span
                  className={`grid size-[26px] place-items-center rounded-control border font-mono text-[10px] ${tileClass(step.tone)}`}
                >
                  {step.type.slice(0, 1)}
                </span>
                <span className="grid min-w-0 gap-1">
                  <span className="font-mono text-[10px] leading-none font-medium tracking-[0.05em] text-fg-subtle">
                    STEP {index + 1} · {step.type}
                  </span>
                  <span className="truncate text-[13px] leading-4 font-medium text-fg">
                    {step.name}
                  </span>
                </span>
              </div>
              <div className="relative h-8 min-w-0 border-b border-dashed border-border">
                <span
                  className={`absolute top-3 h-2 rounded-control ${barClass(step.tone)} ${step.bar}`}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="absolute right-8 bottom-7 left-8 flex flex-wrap justify-between gap-4 font-mono text-xs text-fg-subtle">
        <span>run c21f09aa · refund · worker crash at step 5</span>
        <span>
          {props.signup === true
            ? 'Your first run · about 3 minutes'
            : 'finished once · 0 duplicate charges'}
        </span>
      </div>
    </aside>
  );
}
