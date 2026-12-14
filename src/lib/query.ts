// Server state is held in memory only, for as long as the page is open, and is thrown away
// whenever the company or the signed-in person changes.
import { QueryClient, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { ApiError, api, getTabContext, type CallOptions } from './api.ts';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
      },
      mutations: { retry: false },
    },
  });
}

/** A read that is keyed by the tab's company context, so one company's answer is never shown for another. */
export function useApi<T>(path: string | null, query?: CallOptions['query'], options?: { refetchInterval?: number; enabled?: boolean }): UseQueryResult<T> {
  const tab = getTabContext();
  return useQuery<T>({
    queryKey: ['api', tab.companyId, tab.version, path, query ?? null],
    queryFn: ({ signal }) => api.get<T>(path as string, { query, signal }),
    enabled: path !== null && (options?.enabled ?? true),
    refetchInterval: options?.refetchInterval,
  });
}
