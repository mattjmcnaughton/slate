import { useRouter, useRouterState } from "@tanstack/react-router";

/** Where the workspace is: "/" is the agent alone, "/today" has Today open beside it. */
export function usePath(): string {
  return useRouterState({ select: (s) => s.location.pathname });
}

/** Open a view. Paths are plain strings so the prototype can add views the app has no route for yet. */
export function useGo(): (path: string) => void {
  const router = useRouter();
  return (path) => router.history.push(path);
}
