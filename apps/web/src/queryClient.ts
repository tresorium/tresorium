import { QueryClient } from "@tanstack/react-query";
import type { View } from "@tresorium/core";
import {
  registerSessionClearListener,
  registerSessionUserChangeListener,
} from "./sessionBus.js";

export interface FinancialQueryScope {
  readonly userId: string;
  readonly workspaceId: string;
  readonly view: View;
}

export const STALE_TIME_MS = {
  liveBalance: 15_000,
  summary: 30_000,
  reference: 120_000,
} as const;

/**
 * Builds a strictly scoped query key so financial responses can never collide
 * across users, workspaces, or visibility views (`mine` | `ours` | `all`).
 */
export function financialQueryKey(
  scope: FinancialQueryScope,
  resource: string,
  params?: Readonly<Record<string, unknown>>,
): readonly unknown[] {
  return params
    ? ["financial", scope.userId, scope.workspaceId, scope.view, resource, params]
    : ["financial", scope.userId, scope.workspaceId, scope.view, resource];
}

/**
 * Creates a strictly in-memory TanStack Query v5 client (zero localStorage,
 * zero IndexedDB, zero persistence plugins).
 */
export function createTresoriumQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        staleTime: STALE_TIME_MS.summary,
        gcTime: 5 * 60_000,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

export const queryClient: QueryClient = createTresoriumQueryClient();

/**
 * Synchronously aborts all in-flight queries and wipes the entire in-memory
 * query + mutation cache. Must run on logout, session clear, offline switch,
 * user switch, workspace switch, view change, and permission revocation.
 */
export function clearFinancialQueryCache(
  client: QueryClient = queryClient,
): void {
  for (const query of client.getQueryCache().getAll()) {
    void query.cancel({ silent: true, revert: false });
  }
  client.clear();
}

registerSessionClearListener(() => {
  clearFinancialQueryCache(queryClient);
});

registerSessionUserChangeListener(() => {
  clearFinancialQueryCache(queryClient);
});
