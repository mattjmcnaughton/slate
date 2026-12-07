import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext } from "@tanstack/react-router";
import { Workspace } from "../components/Workspace";

// One workspace for every path: it reads the path and opens the panel it names
// ("/today" beside the agent, "/settings/types" full screen). See Workspace.panelOf.
export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Workspace,
});
