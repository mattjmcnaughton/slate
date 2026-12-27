import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { useCallback } from "react";
import { api } from "./api";
import { LISTS, agendaQuery, qk, tasksQuery } from "./queries";

/** Where the workspace is: "/" is the agent alone, "/today" has Today open beside it. */
export function usePath(): string {
  return useRouterState({ select: (s) => s.location.pathname });
}

/** Open a view. The workspace reads the path itself, so paths are plain strings. */
export function useGo(): (path: string) => void {
  const router = useRouter();
  return useCallback((path: string) => router.history.push(path), [router]);
}

/**
 * Warm the cache for a view before it opens (hover or focus on its nav item), so the
 * click lands on data. Uses the same query definitions as the panels.
 */
export function prefetchPath(qc: QueryClient, path: string) {
  const [, head, id] = path.split("/");
  switch (head) {
    case "today":
      return qc.prefetchQuery(agendaQuery(qc));
    case "upcoming":
      return qc.prefetchQuery(agendaQuery(qc, 21));
    case "calendar":
      return qc.prefetchQuery(agendaQuery(qc, 7));
    case "inbox":
      return qc.prefetchQuery(tasksQuery(LISTS.inbox));
    case "all":
      return qc.prefetchQuery(tasksQuery(LISTS.all));
    case "notes":
      return id ? undefined : qc.prefetchQuery(tasksQuery(LISTS.notes));
    case "projects":
      return id ? qc.prefetchQuery(tasksQuery(LISTS.project(id))) : undefined;
    case "areas":
      return id ? qc.prefetchQuery(tasksQuery(LISTS.area(id))) : undefined;
    case "types":
      return id ? qc.prefetchQuery(tasksQuery(LISTS.type(id))) : undefined;
    case "review":
      return qc.prefetchQuery({
        queryKey: qk.pending,
        queryFn: () => api.pendingChanges("all"),
      });
    default:
      return undefined;
  }
}

/** Props for a nav item that prefetches its view on hover and keyboard focus. */
export function usePrefetch(path: string) {
  const qc = useQueryClient();
  const warm = () => {
    void prefetchPath(qc, path);
  };
  return { onMouseEnter: warm, onFocus: warm, onTouchStart: warm };
}
