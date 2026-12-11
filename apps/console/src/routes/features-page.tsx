import type { FeatureFlagMetadata, FlagsResponse } from '@relay/contract/feature-flags';
import type { JSX } from 'react';

const FLAG_SOURCES = { env: 'Environment variable', default: 'Profile default' } as const;

function flagValue(value: boolean): string {
  return value ? 'On' : 'Off';
}

export function FeaturesPage({
  boot,
  registry,
}: {
  boot: FlagsResponse;
  registry: readonly FeatureFlagMetadata[];
}): JSX.Element {
  const reportedFlags = new Map(boot.flags.map((flag) => [flag.name, flag]));

  return (
    <>
      <p className="m-0">
        Defaults shown for the <strong>{boot.profile}</strong> profile. To change a read-only boot
        flag, set the environment variable named in its heading and restart the affected processes.
        For worker-only flags, check the worker configuration for current values and sources.
      </p>
      <div className="grid divide-y divide-border rounded-control border border-border bg-surface">
        {registry.map(({ name, description, default: defaultValue, graded }) => {
          const reported = reportedFlags.get(name);
          return (
            <article
              key={name}
              aria-labelledby={`feature-${name}`}
              className="grid gap-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] md:gap-x-6"
            >
              <h2
                id={`feature-${name}`}
                className="m-0 wrap-anywhere font-mono text-sm font-semibold"
              >
                {name}
              </h2>
              <dl className="m-0 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4 md:row-span-2">
                <div>
                  <dt className="label-caps text-fg-subtle">Current value</dt>
                  <dd className="m-0">
                    {reported ? <OnOff on={reported.value} /> : 'Unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="label-caps text-fg-subtle">Source</dt>
                  <dd className="m-0">
                    {reported ? FLAG_SOURCES[reported.source] : 'Unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="label-caps text-fg-subtle">Default</dt>
                  <dd className="m-0">{flagValue(defaultValue)}</dd>
                </div>
                <div>
                  <dt className="label-caps text-fg-subtle">Profiles</dt>
                  <dd className="m-0">
                    {graded === 'settable' ? 'Graded and production' : 'Production only'}
                  </dd>
                </div>
              </dl>
              <p className="m-0 text-sm text-fg-muted md:col-start-1">
                {reported?.description ?? description}
              </p>
            </article>
          );
        })}
      </div>
    </>
  );
}

// The preview's state pill: a dot beside the word, so the state never rests on colour alone.
function OnOff({ on }: { on: boolean }): JSX.Element {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-control border border-border bg-subtle px-1.5 text-xs">
      <span
        aria-hidden="true"
        className={`size-1.5 rounded-control ${on ? 'bg-success-solid' : 'bg-fg-subtle'}`}
      />
      {flagValue(on)}
    </span>
  );
}
