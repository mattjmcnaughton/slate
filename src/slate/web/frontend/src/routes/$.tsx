import { createFileRoute, redirect } from "@tanstack/react-router";

/** Views that became Triage: the Inbox and Notes. Old links and bookmarks land there. */
const MOVED = new Set(["inbox", "notes"]);

/** Every other path is a view the workspace opens itself (see Workspace.panelOf). */
export const Route = createFileRoute("/$")({
  beforeLoad: ({ params, search }) => {
    if (MOVED.has(params._splat?.split("/")[0] ?? "")) {
      throw redirect({ to: "/$", params: { _splat: "triage" }, search, replace: true });
    }
  },
  component: () => null,
});
