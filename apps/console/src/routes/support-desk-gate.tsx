import type { FlagName } from '@relay/contract';
import { lazy, Suspense, type JSX } from 'react';
import { Loading } from '../components/loading.js';
import { ErrorBanner } from '../components/error-banner.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';

const flag: FlagName = 'RELAY_SUPPORT_DESK';
const Page = lazy(async () => {
  const module = await import('./support-desk/page.js');
  return { default: module.SupportDeskPage };
});

export function SupportDeskGate(): JSX.Element {
  // The shell reads the same flags; one parsed cache entry serves both.
  const settings = useBootFlagsQuery();
  if (settings.isPending) return <Loading />;
  if (settings.isError)
    return <ErrorBanner error={settings.error} onRetry={() => void settings.refetch()} />;
  if (
    settings.data.profile !== 'production' ||
    !settings.data.flags.some((entry) => entry.name === flag && entry.value)
  ) {
    return <h1>Support desk is unavailable.</h1>;
  }
  return (
    <Suspense fallback={<Loading />}>
      <Page />
    </Suspense>
  );
}
