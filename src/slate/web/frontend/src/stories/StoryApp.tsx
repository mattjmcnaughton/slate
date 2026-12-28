import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  type AnyRouter,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { type ReactNode, createContext, useContext, useEffect, useState } from "react";
import { routeTree } from "../routeTree.gen";
import { type ComposerSeed, type Exchange, useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { type Scenario, resetMockApi, tuneMockApi } from "./mockApi";

/** Setup for the workspace beyond the path: what the mock data and the desk hold. */
export interface DeskParams {
  /** none: a fresh day. demo: the seeded conversation. streaming: a reply mid-stream. */
  conversation?: "none" | "demo" | "streaming";
  composer?: ComposerSeed;
  /** Hide the agent column: the app by hand. */
  byHand?: boolean;
  /** Only Slate's own drafts; no background proposals or actions. */
  quiet?: boolean;
  editingRules?: boolean;
  board?: boolean;
  /** The owner's AI key: saved (default), none, or the server cannot store keys. */
  modelKey?: "saved" | "none" | "unavailable";
  /** Other calendars: Fastmail connected (default), or none. */
  calendars?: boolean;
  /** Home lists the setup steps, as on a new account. Hidden by default in stories. */
  setup?: boolean;
}

const STREAMING: Exchange = {
  key: "streaming",
  owner: { content: "Plan my Saturday around the tile shop.", images: [], imageCount: 0 },
  tools: [
    { name: "get_overview", status: "done" },
    { name: "find_tasks", status: "done" },
  ],
  text: "Saturday has three stops and they are close together. Start at the tile shop when it opens at 9, since the samples",
  pendingIds: [],
  applied: [],
  streaming: true,
};

type UIState = ReturnType<typeof useUI.getState>;

/** Per-story settings, read from `parameters.slate`. */
export interface SlateParams {
  /** Render the whole app (shell and page) at this path; otherwise just the story. */
  route?: string;
  scenario?: Scenario;
  /** UI store state to open, such as the palette, quick add, or a task's detail. */
  ui?: Partial<UIState>;
  /** Workspace setup for the route: conversation, capture box, by hand, board. */
  desk?: DeskParams;
  /** A story that draws its own whole screen: fill the frame and start at this path. */
  frame?: string;
}

const RESET: Partial<UIState> = {
  visibleIds: [],
  selectedId: null,
  checkedIds: [],
  detailId: null,
  palette: null,
  quickAdd: false,
  inlineQuickAdd: null,
  menu: null,
  assigneeFilter: null,
  confirm: null,
  shortcuts: false,
  page: {},
  toasts: [],
};

const StoryContent = createContext<ReactNode>(null);
const Content = () => <>{useContext(StoryContent)}</>;

/** One root that renders the story at every path: the prototype reads the path itself. */
function bareTree() {
  const root = createRootRoute({ component: Content });
  return root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/" }),
    createRoute({ getParentRoute: () => root, path: "$" }),
  ]);
}

/**
 * Fresh mock data, query cache, UI store, and router for each story. Components
 * get a bare router (they use links and navigation); screens get the real route tree.
 */
export function StoryApp({ params, children }: { params: SlateParams; children: ReactNode }) {
  const screen = params.route;
  const [env] = useState(() => {
    resetMockApi(params.scenario ?? "demo");
    // Screens get their UI state once the page is up (below); components get it now.
    useUI.setState({ ...RESET, ...(screen ? {} : params.ui) });
    const desk = params.desk ?? {};
    tuneMockApi({
      conversation: desk.conversation !== "none",
      quiet: desk.quiet,
      modelKey: desk.modelKey,
      calendars: desk.calendars,
    });
    useDesk.setState({
      byHand: Boolean(desk.byHand),
      setupHidden: !desk.setup,
      board: Boolean(desk.board),
      reviewCursor: 0,
      live: desk.conversation === "streaming" ? [STREAMING] : null,
      composerSeed: desk.composer ?? null,
      editingRules: Boolean(desk.editingRules),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
    });
    const history = createMemoryHistory({ initialEntries: [screen ?? params.frame ?? "/"] });
    const router: AnyRouter = params.route
      ? createRouter({ routeTree, history, context: { queryClient } })
      : createRouter({ routeTree: bareTree(), history });
    return { queryClient, router };
  });

  // The shell clears the selection and detail pane when its route first renders,
  // so open layers only after that, as a keypress would.
  useEffect(() => {
    if (!screen || !params.ui) return;
    const ui = params.ui;
    const t = window.setTimeout(() => useUI.setState(ui), 400);
    return () => window.clearTimeout(t);
  }, [screen, params.ui]);

  return (
    <QueryClientProvider client={env.queryClient}>
      <StoryContent.Provider value={children}>
        <RouterProvider router={env.router} />
      </StoryContent.Provider>
    </QueryClientProvider>
  );
}
