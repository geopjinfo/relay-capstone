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
      <div className="grid gap-2">
        {registry.map(({ name, description, default: defaultValue, graded }) => {
          const reported = reportedFlags.get(name);
          return (
            <article
              key={name}
              aria-labelledby={`feature-${name}`}
              className="grid gap-2 rounded-control border border-border bg-surface p-3"
            >
              <h2 id={`feature-${name}`} className="m-0 wrap-anywhere font-mono text-base">
                {name}
              </h2>
              <p className="m-0">{reported?.description ?? description}</p>
              <dl className="m-0 grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div>
                  <dt className="text-fg-muted">Current value</dt>
                  <dd className="m-0">{reported ? flagValue(reported.value) : 'Unavailable'}</dd>
                </div>
                <div>
                  <dt className="text-fg-muted">Source</dt>
                  <dd className="m-0">
                    {reported ? FLAG_SOURCES[reported.source] : 'Unavailable'}
                  </dd>
                </div>
                <div>
                  <dt className="text-fg-muted">Default</dt>
                  <dd className="m-0">{flagValue(defaultValue)}</dd>
                </div>
                <div>
                  <dt className="text-fg-muted">Profiles</dt>
                  <dd className="m-0">
                    {graded === 'settable' ? 'Graded and production' : 'Production only'}
                  </dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
    </>
  );
}
