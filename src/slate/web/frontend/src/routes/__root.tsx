import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, useRouterState } from "@tanstack/react-router";
import { Suspense, lazy } from "react";
import { Connect } from "../components/Connect";
import { Workspace } from "../components/Workspace";
import { currentUser } from "../lib/api";
import { qk } from "../lib/queries";

// A visitor who is not signed in sees the landing page; only its chunk loads for them.
const Landing = lazy(() => import("../components/Landing"));

async function session(qc: QueryClient) {
  const me = await currentUser();
  if (me) qc.setQueryData(qk.me, me);
  return me;
}

/** The workspace for someone signed in, the landing page for anyone else. Someone this
 * device already knows (lists kept from an earlier visit) opens straight onto the
 * workspace, which still sends an ended session to sign in. */
function SignedIn() {
  const qc = useQueryClient();
  const known = qc.getQueryData(qk.me) !== undefined;
  const check = useQuery({
    queryKey: ["session"],
    queryFn: () => session(qc),
    enabled: !known,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  if (known || check.isError || check.data) return <Workspace />;
  if (check.isPending) return null;
  return (
    <Suspense fallback={null}>
      <Landing />
    </Suspense>
  );
}

// One workspace for every path: it reads the path and opens the panel it names
// ("/today" beside the agent, "/settings/rules" full screen). See Workspace.panelOf.
// /connect stands alone: an MCP client's sign-in, answered outside the workspace.
// /welcome always shows the landing page, signed in or not.
function Root() {
  const path = useRouterState({ select: (s) => s.location.pathname }).replace(/\/$/, "");
  if (path === "/connect") return <Connect />;
  if (path === "/welcome") {
    return (
      <Suspense fallback={null}>
        <Landing />
      </Suspense>
    );
  }
  return <SignedIn />;
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  component: Root,
});
