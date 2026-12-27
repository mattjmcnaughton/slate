import "./fonts";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createRouter } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ApiError } from "./lib/api";
import { routeTree } from "./routeTree.gen";
import "./stores/theme";
import "./index.css";
import { useUI } from "./stores/ui";

// A read that still fails after its retries leaves its list on a skeleton. Say so once,
// with a way to try again, instead of leaving the page looking busy for ever.
let told = 0;
const queryCache = new QueryCache({
  onError: (err) => {
    // Below 500 the server answered: signed out (which redirects) or not found.
    if (err instanceof ApiError && err.status < 500) return;
    if (Date.now() - told < 8000) return;
    told = Date.now();
    useUI.getState().toast({
      tone: "error",
      message: "Slate could not reach the server.",
      action: {
        label: "Try again",
        run: () =>
          void queryClient.refetchQueries({ predicate: (q) => q.state.status === "error" }),
      },
    });
  },
});

const queryClient = new QueryClient({
  queryCache,
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
  mutationCache: new MutationCache(),
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
}
