import { createFileRoute } from "@tanstack/react-router";

/** Home: the agent, with nothing open beside it. The workspace draws it. */
export const Route = createFileRoute("/")({ component: () => null });
