import { createFileRoute } from "@tanstack/react-router";

/** Every other path is a view the workspace opens itself (see Workspace.panelOf). */
export const Route = createFileRoute("/$")({ component: () => null });
