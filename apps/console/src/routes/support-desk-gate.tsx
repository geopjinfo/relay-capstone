// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- This entry point uses Zod Mini under the console CSP.
import { FlagsResponse } from '@relay/contract/feature-flags';
import type { FlagName } from '@relay/contract';
import { useQuery } from '@tanstack/react-query';
import { lazy, Suspense, type JSX } from 'react';
import { useApi } from '../api/api-context.js';
import { getFlags } from '../api/endpoints.js';
import { Loading } from '../components/loading.js';
import { ErrorBanner } from '../components/error-banner.js';
import { queryKeys } from '../hooks/query-keys.js';

const flag: FlagName = 'RELAY_SUPPORT_DESK';
const Page = lazy(() => import('./support-desk/page.js'));

export default function SupportDeskGate(): JSX.Element {
  const { client } = useApi();
  const settings = useQuery({
    queryKey: queryKeys.flags(),
    queryFn: ({ signal }) => getFlags(client, signal),
    select: (response) => FlagsResponse.parse(response.body),
    retry: false,
    staleTime: Infinity,
  });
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
