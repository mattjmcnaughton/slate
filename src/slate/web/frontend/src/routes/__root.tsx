import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, useRouterState } from "@tanstack/react-router";
import { Connect } from "../components/Connect";
import { Workspace } from "../components/Workspace";

// One workspace for every path: it reads the path and opens the panel it names
// ("/today" beside the agent, "/settings/types" full screen). See Workspace.panelOf.
// /connect stands alone: an MCP client's sign-in, answered outside the workspace.
function Root() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  return path.replace(/\/$/, "") === "/connect" ? <Connect /> : <Workspace />;
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
});
