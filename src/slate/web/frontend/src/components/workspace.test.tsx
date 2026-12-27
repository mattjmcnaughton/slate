import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Task } from "../lib/api";
import { qk, useDeleteTasks, usePatchTask } from "../lib/queries";
import { useUI } from "../stores/ui";
import { StoryApp } from "../stories/StoryApp";
import { installMockApi } from "../stories/mockApi";

let phone = false;

beforeAll(() => {
  window.matchMedia = (query: string) =>
    ({ matches: phone, media: query, addEventListener() {}, removeEventListener() {} }) as never;
  Element.prototype.scrollIntoView = () => {};
  window.scrollTo = () => {};
  installMockApi();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useUI.setState({ toasts: [] });
});

// Unmount and let the mock API's in-flight replies land before jsdom goes away.
afterAll(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 200));
});

const task = (id: string, title: string): Task =>
  ({ id, key: "SLT-1", title, status: "todo", kind: "task", label_ids: [] }) as unknown as Task;

function withClient(qc: QueryClient) {
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

describe("optimistic writes", () => {
  it("an edit shows at once and rolls back when the server refuses it", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const list = qk.tasks({ inbox: true });
    qc.setQueryData(list, [task("a", "Before")]);
    let refuse: (r: Response) => void = () => {};
    vi.spyOn(window, "fetch").mockImplementation(
      () =>
        new Promise<Response>((r) => {
          refuse = r;
        }),
    );
    const { result } = renderHook(() => usePatchTask(), { wrapper: withClient(qc) });

    act(() => result.current.mutate({ id: "a", patch: { title: "After" } }));
    await waitFor(() => expect(qc.getQueryData<Task[]>(list)?.[0].title).toBe("After"));

    refuse(new Response(JSON.stringify({ detail: "no" }), { status: 422 }));
    await waitFor(() => expect(qc.getQueryData<Task[]>(list)?.[0].title).toBe("Before"));
  });

  it("a delete leaves at once, and Undo in time sends nothing", async () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const list = qk.tasks({ inbox: true });
    qc.setQueryData(list, [task("a", "Keep me"), task("b", "Other")]);
    const fetch = vi.spyOn(window, "fetch");
    const { result } = renderHook(() => useDeleteTasks(), { wrapper: withClient(qc) });

    act(() => result.current(["a"]));
    expect(qc.getQueryData<Task[]>(list)?.map((t) => t.id)).toEqual(["b"]);

    const toasts = useUI.getState().toasts;
    const toast = toasts[toasts.length - 1];
    act(() => toast?.action?.run());
    expect(qc.getQueryData<Task[]>(list)?.map((t) => t.id)).toEqual(["a", "b"]);
    vi.advanceTimersByTime(10_000);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("phone layout", () => {
  it("home is the agent with the slate; a tab opens a list full screen, still with the tabs", async () => {
    phone = true;
    try {
      render(<StoryApp params={{ route: "/" }}>{null}</StoryApp>);
      const tabs = await screen.findByRole("navigation", { name: "Main" });
      expect(screen.getByRole("form", { name: "Capture or ask" })).toBeTruthy();

      fireEvent.click(within(tabs).getByRole("button", { name: /Today/ }));
      await screen.findByRole("region", { name: "Today" });
      // The agent column makes way for the list; the tab bar stays.
      expect(screen.queryByRole("form", { name: "Capture or ask" })).toBeNull();
      expect(within(tabs).getByRole("button", { name: /Today/ }).getAttribute("aria-current")).toBe(
        "page",
      );
      expect(await screen.findByText("Call the dentist to reschedule")).toBeTruthy();
    } finally {
      phone = false;
    }
  });
});

describe("first run", () => {
  // Each of these leaves a whole app mounted; clear it so later tests find one of each.
  afterEach(cleanup);

  it("home lists what is left to set up, and a failed capture puts the words back", async () => {
    render(
      <StoryApp
        params={{
          route: "/",
          scenario: "empty",
          desk: { conversation: "none", setup: true, modelKey: "none", calendars: false },
        }}
      >
        {null}
      </StoryApp>,
    );
    const steps = await screen.findByRole("region", { name: /Set up Slate/ });
    for (const step of [/Add your AI key/, /Write how you work/, /Connect your calendar/]) {
      expect(within(steps).getByRole("button", { name: step })).toBeTruthy();
    }
    fireEvent.click(within(steps).getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("region", { name: /Set up Slate/ })).toBeNull();

    // The server refuses the save: the capture must still be in the box to send again.
    const real = window.fetch;
    vi.spyOn(window, "fetch").mockImplementation((input, init) =>
      String(input).includes("/api/tasks/quick-add")
        ? Promise.resolve(new Response(JSON.stringify({ detail: "down" }), { status: 503 }))
        : real(input, init),
    );
    const box = screen.getByRole("textbox", { name: "Capture a thought or ask Slate" });
    fireEvent.change(box, { target: { value: "Call Sam fri" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(useUI.getState().toasts.some((t) => t.tone === "error")).toBe(true));
    expect((box as HTMLTextAreaElement).value).toBe("Call Sam fri");
  });

  it("an empty workspace can make its first project and area by hand", async () => {
    render(
      <StoryApp params={{ route: "/projects", scenario: "empty", desk: { conversation: "none" } }}>
        {null}
      </StoryApp>,
    );
    expect(await screen.findByText("No projects yet")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "New project name" }), {
      target: { value: "Kitchen remodel" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Area" }), { target: { value: "new" } });
    fireEvent.change(screen.getByRole("textbox", { name: "New area name" }), {
      target: { value: "Home" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));
    const panel = screen.getByRole("region", { name: "Projects" });
    expect(await within(panel).findByRole("button", { name: /Kitchen remodel/ })).toBeTruthy();
    expect(within(panel).getByRole("heading", { name: "Home" })).toBeTruthy();
  });
});

describe("bring your own key", () => {
  it("with the agent on but no AI key, home points to Settings and Enter files as typed", async () => {
    render(
      <StoryApp params={{ route: "/", desk: { conversation: "none", modelKey: "none" } }}>
        {null}
      </StoryApp>,
    );
    expect(await screen.findByText(/Add your AI key to talk to the agent/)).toBeTruthy();
    const box = screen.getByRole("textbox", { name: "Capture a thought or ask Slate" });
    fireEvent.change(box, { target: { value: "Buy stamps" } });
    // Send becomes Add: nothing goes to the agent, which would answer 409 model_key_required.
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() =>
      expect(useUI.getState().toasts.some((t) => /^Added SLT-/.test(t.message))).toBe(true),
    );
  });
});
