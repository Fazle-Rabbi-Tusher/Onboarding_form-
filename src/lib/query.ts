// Server state is held in memory only, for as long as the page is open, and is thrown away
// when the person signs out.
import { QueryClient, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { ApiError, api, type CallOptions } from './api.ts';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        retry: (count, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && count < 2,
      },
      mutations: { retry: false },
    },
  });
}

export function useApi<T>(path: string | null, query?: CallOptions['query']): UseQueryResult<T> {
  return useQuery<T>({
    queryKey: ['api', path, query ?? null],
    queryFn: ({ signal }) => api.get<T>(path as string, { query, signal }),
    enabled: path !== null,
  });
}
