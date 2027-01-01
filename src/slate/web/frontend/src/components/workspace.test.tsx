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
import type { Agenda, Task } from "../lib/api";
import { addDays } from "../lib/dates";
import { qk, useDeleteTasks, usePatchTask } from "../lib/queries";
import { useUI } from "../stores/ui";
import { StoryApp } from "../stories/StoryApp";
import { taskKeyIn } from "./Palette";
import { aid, cid, installMockApi, today as mockToday, pid, tid } from "../stories/mockApi";

let phone = false;

beforeAll(() => {
  window.matchMedia = (query: string) =>
    ({ matches: phone, media: query, addEventListener() {}, removeEventListener() {} }) as never;
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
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

/** Wait for the mock API to answer what was sent, so a late write can't land in the next test. */
async function answered(sent: { mock: { results: { value: unknown }[] } }) {
  await act(() => Promise.allSettled(sent.mock.results.map((r) => r.value)));
}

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

  it("a late reply to an earlier edit does not undo a later edit on screen", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const list = qk.tasks({ inbox: true });
    qc.setQueryData(list, [task("a", "Haircut")]);
    const replies: ((r: Response) => void)[] = [];
    vi.spyOn(window, "fetch").mockImplementation(
      () => new Promise<Response>((r) => replies.push(r)),
    );
    const reply = (fields: Partial<Task>) =>
      new Response(JSON.stringify({ ...task("a", "Haircut"), ...fields }), { status: 200 });
    const { result } = renderHook(() => usePatchTask(), { wrapper: withClient(qc) });
    const shown = () => qc.getQueryData<Task[]>(list)?.[0];

    act(() => result.current.mutate({ id: "a", patch: { location: "Supercuts" } }));
    await waitFor(() => expect(replies).toHaveLength(1));
    act(() => result.current.mutate({ id: "a", patch: { people: ["Sam"] } }));
    await waitFor(() => expect(replies).toHaveLength(2));
    expect(shown()?.people).toEqual(["Sam"]);

    // The server saved both; the later reply arrives first, the earlier one after it.
    replies[1](reply({ location: "Supercuts", people: ["Sam"] }));
    await waitFor(() => expect(shown()?.location).toBe("Supercuts"));
    replies[0](reply({ location: "Supercuts", people: [] }));
    await new Promise((r) => setTimeout(r, 50));
    expect(shown()?.people).toEqual(["Sam"]);
  });

  it("a new date moves the item to that day of the agenda at once, or to Overdue", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const day = (date: string, tasks: Task[]) => ({ date, tasks, ghosts: [], done: [] });
    const a = { ...task("a", "Measure"), due_date: "2026-12-31" };
    qc.setQueryData(qk.agenda(3), {
      today: "2026-12-30",
      overdue: [],
      days: [day("2026-12-30", []), day("2026-12-31", [a]), day("2027-01-01", [task("b", "Rent")])],
    });
    // The server never answers, so only the optimistic move can put it there.
    vi.spyOn(window, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const { result } = renderHook(() => usePatchTask(), { wrapper: withClient(qc) });
    const where = () => {
      const agenda = qc.getQueryData<Agenda>(qk.agenda(3));
      return [
        agenda?.overdue.map((t) => t.id).join(""),
        ...(agenda?.days.map((d) => d.tasks.map((t) => t.id).join("")) ?? []),
      ];
    };

    act(() => result.current.mutate({ id: "a", patch: { due_date: "2027-01-01" } }));
    await waitFor(() => expect(where()).toEqual(["", "", "", "ba"]));

    act(() => result.current.mutate({ id: "a", patch: { due_date: "2026-12-28" } }));
    await waitFor(() => expect(where()).toEqual(["a", "", "", "b"]));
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

/** The conversation_id each message to the agent was sent with, in order. */
function watchSends(): string[] {
  const sent: string[] = [];
  const real = window.fetch;
  vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    if (String(input).includes("/api/agent/messages") && init?.body instanceof FormData) {
      sent.push(String(init.body.get("conversation_id")));
    }
    return real(input, init);
  });
  return sent;
}

const slateBox = () => screen.getByRole("textbox", { name: "Ask Slate, or add an item" });

describe("the agent beside the lists", () => {
  afterEach(cleanup);

  it("lands on Today with Slate beside it, and Ctrl J hides and shows the column", async () => {
    render(<StoryApp params={{ route: "/" }}>{null}</StoryApp>);
    const today = await screen.findByRole("region", { name: "Today" });
    expect(await within(today).findByText("Call the dentist to reschedule")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getByRole("button", { name: /^Today/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByRole("region", { name: "Slate" })).toBeTruthy();

    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(screen.queryByRole("region", { name: "Slate" })).toBeNull();
    // The list is still there, and so is a way back to the agent.
    expect(screen.getByRole("region", { name: "Today" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show Slate" }));
    expect(screen.getByRole("region", { name: "Slate" })).toBeTruthy();
  });

  it("the morning's plan is first in Slate's column, and one button accepts what waits", async () => {
    render(<StoryApp params={{ route: "/", desk: { conversation: "none" } }}>{null}</StoryApp>);
    const plan = () => within(screen.getByRole("region", { name: "Today's plan" }));
    await screen.findByRole("region", { name: "Today's plan" });
    await waitFor(() => expect(plan().getByText("Call the dentist to reschedule")).toBeTruthy());
    // By time, then what moves to a later day, each with the agent's reason.
    expect(
      plan()
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual([
      expect.stringMatching(/^8amCall the dentist to reschedule15m · Their line opens at 8/),
      expect.stringMatching(/^5:15pmReturn library books30m · Two days overdue/),
      expect.stringMatching(/^LaterBuy paint and rollersMoves to \w+ · Tonight has no room/),
    ]);

    // One item is left as it is; the rest are accepted together.
    fireEvent.click(
      plan().getByRole("button", { name: "Leave Return library books out of the plan" }),
    );
    await waitFor(() => expect(plan().queryByText("Return library books")).toBeNull());
    // Leaving an item out waits out its Undo toast before it is sent. Send it now, as
    // leaving the page does, so it cannot land in a later test's data.
    window.dispatchEvent(new Event("pagehide"));
    fireEvent.click(plan().getByRole("button", { name: "Accept plan" }));
    await waitFor(() => expect(plan().getByText("On your calendar")).toBeTruthy());
    expect(plan().queryByRole("button", { name: "Accept plan" })).toBeNull();
    expect(plan().getAllByRole("listitem")).toHaveLength(2);
    // The moved item leaves Today; the one left out is still there, as it was.
    const today = () => within(screen.getByRole("region", { name: "Today" }));
    await waitFor(() => expect(today().queryByText("Buy paint and rollers")).toBeNull());
    expect(today().getByText("Return library books")).toBeTruthy();
  });

  it("an item becomes an appointment with a place and people, shown on its row", async () => {
    render(
      <StoryApp params={{ route: "/today", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    const today = await screen.findByRole("region", { name: "Today" });
    fireEvent.click(await within(today).findByText("Return library books"));
    fireEvent.click(await screen.findByRole("switch", { name: "Not an appointment" }));
    await screen.findByRole("switch", { name: /^Appointment/ });
    fireEvent.click(screen.getByRole("button", { name: "Edit place" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Place" }), {
      target: { value: "  Main St library " },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Place" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Edit with" }));
    fireEvent.change(screen.getByRole("textbox", { name: "With" }), {
      target: { value: "Sam, , Jo " },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "With" }), { key: "Enter" });
    const people = await screen.findByRole("button", { name: "Edit with" });
    await waitFor(() => expect(within(people).getByText("Jo")).toBeTruthy());
    expect(within(people).getByText("Sam")).toBeTruthy();
    expect(within(today).getByTitle("Appointment at Main St library")).toBeTruthy();
  });

  it("a deadline is a flag with the days left on the row, red once it has passed", async () => {
    render(
      <StoryApp params={{ route: "/today", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    const today = await screen.findByRole("region", { name: "Today" });
    // The library books were to be back yesterday.
    const late = await within(today).findByText("1d late");
    expect(late.className).toContain("text-red");
    fireEvent.click(within(today).getByText("Return library books"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove the deadline" }));
    await waitFor(() => expect(within(today).queryByText("1d late")).toBeNull());
    // Typing a year passes through "0202", which is not saved; a real date is.
    const box = screen.getByLabelText("Deadline");
    fireEvent.change(box, { target: { value: "0202-01-01" } });
    fireEvent.change(box, { target: { value: "2099-01-01" } });
    const left = await within(today).findByText(/^\d+d left$/);
    expect(left.className).toContain("text-ink3");
    expect(within(today).queryByText(/d late$/)).toBeNull();
  });

  it("a project's deadline is set on its page and warns on Today once it is close", async () => {
    render(
      <StoryApp params={{ route: `/projects/${pid(3)}`, desk: { conversation: "none" } }}>
        {null}
      </StoryApp>,
    );
    const box = await screen.findByLabelText("Deadline");
    await waitFor(() => expect((box as HTMLInputElement).value).toBe(addDays(mockToday, 10)));
    // Ten days out is not on Today yet; tomorrow is close enough to warn about.
    fireEvent.change(box, { target: { value: addDays(mockToday, 1) } });
    await screen.findByText("1d left");
    fireEvent.click(screen.getByRole("button", { name: /^Today/ }));
    const today = await screen.findByRole("region", { name: "Today" });
    const row = await within(today).findByTitle(/^Project deadline/);
    expect(row.textContent).toContain("Q1 planning");
    expect(within(row).getByText("1d left").className).toContain("text-amber");
  });

  it("a project's every field is edited in one form and shows wherever the project does", async () => {
    render(
      <StoryApp params={{ route: `/projects/${pid(3)}`, desk: { conversation: "none" } }}>
        {null}
      </StoryApp>,
    );
    await screen.findByRole("heading", { level: 1, name: "Q1 planning" });
    const sent = vi.spyOn(window, "fetch");
    // Shift E opens the form; Esc drops what was typed.
    fireEvent.keyDown(window, { key: "E", shiftKey: true });
    let form = await screen.findByRole("dialog", { name: "Edit project" });
    const name = () => within(form).getByRole("textbox", { name: "Project name" });
    fireEvent.change(name(), { target: { value: "Dropped" } });
    fireEvent.keyDown(name(), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    form = screen.getByRole("dialog", { name: "Edit project" });
    expect((name() as HTMLInputElement).value).toBe("Q1 planning");
    fireEvent.change(name(), { target: { value: "Q2 planning" } });
    fireEvent.change(within(form).getByRole("combobox", { name: "Area" }), {
      target: { value: aid(4) },
    });
    fireEvent.change(within(form).getByRole("combobox", { name: "Status" }), {
      target: { value: "paused" },
    });
    fireEvent.change(within(form).getByLabelText("Deadline"), {
      target: { value: addDays(mockToday, 3) },
    });
    fireEvent.click(within(form).getByRole("radio", { name: "#b8324a" }));
    const notes = within(form).getByRole("textbox", { name: "Description" });
    fireEvent.change(notes, { target: { value: "Next quarter's roadmap." } });
    fireEvent.keyDown(notes, { key: "Enter", ctrlKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();

    // The page, the rail, and the Projects list all show the new name, area, and status.
    await screen.findByRole("heading", { level: 1, name: "Q2 planning" });
    expect(screen.getByText("Side projects", { selector: "header span" })).toBeTruthy();
    expect(screen.getByText("Next quarter's roadmap.")).toBeTruthy();
    expect((screen.getByLabelText("Deadline") as HTMLInputElement).value).toBe(
      addDays(mockToday, 3),
    );
    expect(screen.queryAllByText("Q1 planning")).toHaveLength(0);
    const rail = screen.getByRole("navigation", { name: "Main" });
    const group = within(rail).getByText("Side projects").closest("div.mb-1\\.5") as HTMLElement;
    expect(within(group).getByRole("button", { name: /^Q2 planning/ })).toBeTruthy();
    fireEvent.click(within(rail).getByRole("button", { name: "Projects" }));
    const panel = await screen.findByRole("region", { name: "Projects" });
    const section = within(panel).getByRole("heading", { name: "Side projects" }).parentElement
      ?.parentElement as HTMLElement;
    const row = within(section).getByRole("button", { name: /^Q2 planning/ });
    expect(row.textContent).toContain("Paused");
    await answered(sent);
  });

  it("an area's name, color, and description are edited from the Projects list", async () => {
    render(
      <StoryApp params={{ route: "/projects", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    const panel = await screen.findByRole("region", { name: "Projects" });
    const sent = vi.spyOn(window, "fetch");
    fireEvent.click(await within(panel).findByRole("button", { name: "Edit Health" }));
    const form = screen.getByRole("dialog", { name: "Edit area" });
    fireEvent.change(within(form).getByRole("textbox", { name: "Area name" }), {
      target: { value: "Fitness" },
    });
    fireEvent.click(within(form).getByRole("radio", { name: "#7a4bb0" }));
    fireEvent.change(within(form).getByRole("textbox", { name: "Description" }), {
      target: { value: "Running and the gym." },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));

    const heading = await within(panel).findByRole("heading", { name: "Fitness" });
    expect(within(panel).queryByRole("heading", { name: "Health" })).toBeNull();
    expect(within(panel).getByText("Running and the gym.")).toBeTruthy();
    expect((heading.querySelector("span") as HTMLElement).style.background).toBe(
      "rgb(122, 75, 176)",
    );
    // The rail groups projects under the new name too.
    expect(screen.getAllByText("Fitness").length).toBeGreaterThan(1);
    await answered(sent);
  });

  it("an area with no projects still shows on the Projects list, so it can be edited", async () => {
    render(
      <StoryApp params={{ route: "/projects", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    const panel = await screen.findByRole("region", { name: "Projects" });
    const sent = vi.spyOn(window, "fetch");
    // Move Half marathon, Health's only project, to Home.
    fireEvent.click(await within(panel).findByRole("button", { name: /^Half marathon/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Area" }), { target: { value: aid(1) } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Home", { selector: "header span" });
    fireEvent.click(screen.getByRole("button", { name: "Projects" }));
    const list = await screen.findByRole("region", { name: "Projects" });
    const health = (await within(list).findByRole("heading", { name: "Health" })).closest(
      "section",
    ) as HTMLElement;
    expect(within(health).getByText("No projects in this area yet.")).toBeTruthy();
    expect(within(health).getByRole("button", { name: "Edit Health" })).toBeTruthy();
    await answered(sent);
  });

  it("an archived project leaves the sidebar for Archived, and Unarchive brings it back", async () => {
    render(
      <StoryApp params={{ route: `/projects/${pid(3)}`, desk: { conversation: "none" } }}>
        {null}
      </StoryApp>,
    );
    const nav = await screen.findByRole("navigation", { name: "Main" });
    await within(nav).findByText("Q1 planning");
    fireEvent.click(await screen.findByRole("button", { name: "Archive Q1 planning" }));
    // The page stays open and says why the project is out of the lists.
    await screen.findByText(/Archived just now/);
    await waitFor(() => expect(within(nav).queryByText("Q1 planning")).toBeNull());
    expect(screen.getByRole("button", { name: "Unarchive Q1 planning" })).toBeTruthy();

    fireEvent.click(within(nav).getByRole("button", { name: "Projects" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Archived/ }));
    const row = await screen.findByRole("button", { name: /^Q1 planning/ });
    expect(row.textContent).toContain("archived just now");
    fireEvent.click(screen.getByRole("button", { name: "Unarchive Q1 planning" }));
    await within(nav).findByText("Q1 planning");
    await screen.findByText("Nothing archived");
  });

  it("Done shows what got done today under Today, and an item reopens from there", async () => {
    render(
      <StoryApp params={{ route: "/today", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    const today = await screen.findByRole("region", { name: "Today" });
    await within(today).findByText("Call the dentist to reschedule");
    expect(within(today).queryByText("Email the landlord about the lease")).toBeNull();

    const toggle = screen.getByRole("button", { name: "Show done today" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(within(today).getByText("Done today")).toBeTruthy();
    expect(within(today).getByText("Email the landlord about the lease")).toBeTruthy();
    // Finished yesterday: not today's.
    expect(within(today).queryByText("Pay rent")).toBeNull();

    fireEvent.click(
      within(today).getByRole("button", { name: "Reopen Email the landlord about the lease" }),
    );
    // Due today, so it is back under To do, open.
    expect(
      await within(today).findByRole("button", {
        name: "Complete Email the landlord about the lease",
      }),
    ).toBeTruthy();

    fireEvent.click(toggle);
    expect(within(today).queryByText("Done today")).toBeNull();
    expect(within(today).queryByText("Pick up the dry cleaning")).toBeNull();
  });

  it("the detail shows Area and Project apart; a project brings its area, another area drops it", async () => {
    const { unmount } = render(
      <StoryApp
        params={{ route: "/today", ui: { detailId: tid(41) }, desk: { conversation: "none" } }}
      >
        {null}
      </StoryApp>,
    );
    await screen.findByDisplayValue("Pick up dry cleaning");
    // The menu's options, without their number keys.
    const options = () =>
      within(screen.getByRole("listbox"))
        .getAllByRole("option")
        .map((o) => o.textContent?.replace(/\d+$/, ""));
    // Filed straight to Home: Area says so and Project is blank.
    expect(screen.getByRole("button", { name: "Area: Home" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    // Only Home's projects, not Health's or Work's.
    expect(options()).toEqual(["No project", "Kitchen refresh", "Garden beds"]);
    fireEvent.click(screen.getByRole("option", { name: /^Garden beds/ }));
    await screen.findByRole("button", { name: "Project: Garden beds" });
    expect(screen.getByRole("button", { name: "Area: Home" })).toBeTruthy();
    // Another area drops a project that is not in it.
    fireEvent.click(screen.getByRole("button", { name: "Area: Home" }));
    fireEvent.click(screen.getByRole("option", { name: /^Health/ }));
    await screen.findByRole("button", { name: "Area: Health" });
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("");
    // An item with neither leaves both blank.
    act(() => useUI.getState().openDetail(tid(3)));
    await screen.findByDisplayValue("Look into a standing desk");
    expect(screen.getByRole("button", { name: "Area" }).textContent).toBe("");
    expect(screen.getByRole("button", { name: "Project" }).textContent).toBe("");
    unmount();
  });

  it("Escape closes an open item and never leaves the list", async () => {
    render(
      <StoryApp params={{ route: "/triage", desk: { conversation: "none" } }}>{null}</StoryApp>,
    );
    await screen.findByRole("region", { name: "Triage" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("region", { name: "Triage" })).toBeTruthy();
  });

  it("Add saves at once while a reply is streaming; Ask waits for it", async () => {
    render(
      <StoryApp params={{ route: "/today", desk: { conversation: "streaming" } }}>{null}</StoryApp>,
    );
    await screen.findByRole("region", { name: "Today" });
    fireEvent.change(slateBox(), { target: { value: "Buy stamps" } });
    expect((screen.getByRole("button", { name: /^Ask/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Add to Today/ }));
    await waitFor(() =>
      expect(useUI.getState().toasts.some((t) => /^Added SLT-\d+ to Today/.test(t.message))).toBe(
        true,
      ),
    );
    expect((slateBox() as HTMLTextAreaElement).value).toBe("");
  });

  it("a message continues the conversation that resumes; New conversation starts another", async () => {
    const sent = watchSends();
    render(<StoryApp params={{ route: "/today" }}>{null}</StoryApp>);
    // The demo conversation is an hour old, so it is the one that resumes.
    expect(await screen.findByText(/Two things are overdue/)).toBeTruthy();
    fireEvent.change(slateBox(), { target: { value: "And tomorrow?" } });
    fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
    await waitFor(() => expect(sent).toEqual([cid(1)]));
    expect(screen.getByText(/Two things are overdue/)).toBeTruthy();
    // The reply has to end first: conversations cannot be switched while one streams.
    await waitFor(
      () =>
        expect(
          (screen.getByRole("button", { name: "New conversation" }) as HTMLButtonElement).disabled,
        ).toBe(false),
      { timeout: 4000 },
    );

    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(screen.queryByText(/Two things are overdue/)).toBeNull();
    fireEvent.change(slateBox(), { target: { value: "Plan Saturday" } });
    fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).not.toBe(cid(1));
    expect(sent[1]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("applying what Slate drafted marks the changed row until you open it", async () => {
    render(<StoryApp params={{ route: `/projects/${pid(1)}` }}>{null}</StoryApp>);
    const list = await screen.findByRole("region", { name: "Project" });
    const MARK = "Changed by an agent";
    const mark = () => within(list).queryAllByRole("img", { name: MARK });
    await within(list).findByText("Paint the walls");
    expect(mark()).toHaveLength(0);

    const card = (await screen.findByText(/^New task: Pick up tile/)).closest(
      "article",
    ) as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: "Apply" }));
    const row = () =>
      within(list).getByRole("button", { name: /^SLT-\d+ .*Pick up tile at the hardware/ });
    await waitFor(() => expect(within(row()).getByRole("img", { name: MARK })).toBeTruthy());
    expect(mark()).toHaveLength(1);

    fireEvent.click(row());
    await waitFor(() => expect(mark()).toHaveLength(0));
  });

  it("what Slate changed on its own sits under its reply, and Undo takes one change back", async () => {
    render(<StoryApp params={{ route: "/today" }}>{null}</StoryApp>);
    const row = async () =>
      (await screen.findByText("Update SLT-4: Buy birthday card for Sam")).closest(
        "li",
      ) as HTMLElement;
    expect(within(await row()).getByText(/^priority: none → 2, due: /)).toBeTruthy();
    fireEvent.click(within(await row()).getByRole("button", { name: "Undo" }));
    await waitFor(async () => expect(within(await row()).getByText("Undone.")).toBeTruthy());
    expect(within(await row()).queryByRole("button", { name: "Undo" })).toBeNull();
    // The other change of the same reply still has its own.
    const other = (await screen.findByText("Complete SLT-20: Find a training plan")).closest("li");
    expect(within(other as HTMLElement).getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  it("history lists earlier conversations, and opening one shows its messages", async () => {
    render(<StoryApp params={{ route: "/today" }}>{null}</StoryApp>);
    await screen.findByText(/Two things are overdue/);
    fireEvent.click(screen.getByRole("button", { name: "Conversations" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^Suggest how to shape each item in my Triage/ }),
    );
    expect(await screen.findByText(/I suggested a shape for 6 items/)).toBeTruthy();
    expect(screen.queryByText(/Two things are overdue/)).toBeNull();
  });
});

describe("phone layout", () => {
  afterEach(cleanup);

  it("every list has the slate docked above the tabs, and asking opens the conversation over it", async () => {
    phone = true;
    try {
      const sent = watchSends();
      render(<StoryApp params={{ route: "/" }}>{null}</StoryApp>);
      const tabs = await screen.findByRole("navigation", { name: "Main" });
      const today = await screen.findByRole("region", { name: "Today" });
      // With no column for Slate, the morning's plan leads Today until it is answered.
      const plan = () => within(today).getByRole("region", { name: "Today's plan" });
      await waitFor(() => expect(within(plan()).getAllByRole("listitem")).toHaveLength(3));
      fireEvent.click(within(plan()).getByRole("button", { name: "Accept plan" }));
      await waitFor(() =>
        expect(within(today).queryByRole("region", { name: "Today's plan" })).toBeNull(),
      );
      // The agent is not a tab: it is the box on every list.
      expect(within(tabs).queryByRole("button", { name: /Ask/ })).toBeNull();
      expect(screen.queryByRole("region", { name: "Slate" })).toBeNull();

      fireEvent.click(within(tabs).getByRole("button", { name: /Triage/ }));
      await screen.findByRole("region", { name: "Triage" });
      fireEvent.change(slateBox(), { target: { value: "What is overdue?" } });
      fireEvent.click(screen.getByRole("button", { name: /^Ask/ }));
      const sheet = await screen.findByRole("region", { name: "Slate" });
      expect(within(sheet).getByText("What is overdue?")).toBeTruthy();
      await waitFor(() => expect(sent).toHaveLength(1));
      // The list is still under the sheet, and the tabs are still there.
      expect(screen.getByRole("region", { name: "Triage" })).toBeTruthy();
      expect(
        within(tabs)
          .getByRole("button", { name: /Triage/ })
          .getAttribute("aria-current"),
      ).toBe("page");
    } finally {
      phone = false;
    }
  });

  it("short messages sit above Slate's box while the conversation is open, not over its header", async () => {
    phone = true;
    try {
      const say = (message: string) => act(() => useUI.getState().toast({ message }));
      // Every message on screen, including any an earlier test's late reply left behind.
      const messages = () => screen.getAllByRole("status");
      const { unmount } = render(
        <StoryApp params={{ route: "/today", desk: { agentSheet: true } }}>{null}</StoryApp>,
      );
      const sheet = await screen.findByRole("region", { name: "Slate" });
      say("Applied to the sheet");
      const mine = within(sheet).getByText("Applied to the sheet");
      expect(messages().every((m) => sheet.contains(m))).toBe(true);
      // It shares the box's wrapper, which is what places it just above the box.
      expect(mine.closest("[aria-live]")?.parentElement).toBe(
        slateBox().closest("form")?.parentElement,
      );

      // Earlier conversations have no box: the message stays inside the sheet.
      fireEvent.click(within(sheet).getByRole("button", { name: "Conversations" }));
      expect(within(sheet).getByText("Applied to the sheet")).toBeTruthy();
      expect(messages().every((m) => sheet.contains(m))).toBe(true);
      unmount();
      act(() => useUI.setState({ toasts: [] }));

      // With the sheet closed the message is on the list's screen, as before.
      render(<StoryApp params={{ route: "/today" }}>{null}</StoryApp>);
      await screen.findByRole("region", { name: "Today" });
      expect(screen.queryByRole("region", { name: "Slate" })).toBeNull();
      say("Added to the list");
      expect(screen.getAllByText("Added to the list")).toHaveLength(1);
    } finally {
      phone = false;
    }
  });
});

describe("first run", () => {
  // Each of these leaves a whole app mounted; clear it so later tests find one of each.
  afterEach(cleanup);

  it("Slate's column lists what is left to set up, and an add the server cannot take waits", async () => {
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

    // The server cannot be reached: the line waits in the list, not in the box, and is
    // saved when the server is back.
    let down = true;
    const real = window.fetch;
    vi.spyOn(window, "fetch").mockImplementation((input, init) =>
      down && String(input).includes("/api/tasks/quick-add")
        ? Promise.resolve(new Response(JSON.stringify({ detail: "down" }), { status: 503 }))
        : real(input, init),
    );
    fireEvent.change(slateBox(), { target: { value: "Call Sam fri" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add to Today/ }));
    expect((slateBox() as HTMLTextAreaElement).value).toBe("");
    const waiting = await screen.findByRole("list", { name: "Not saved yet" });
    expect(within(waiting).getByText("Call Sam fri")).toBeTruthy();
    const errors = useUI.getState().toasts.filter((t) => t.tone === "error");
    expect(errors.map((t) => t.message)).toEqual([]);

    down = false;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Not saved yet" })).toBeNull());
    expect(useUI.getState().toasts.some((t) => /^Added SLT-\d+ to Today/.test(t.message))).toBe(
      true,
    );
  });

  it("setup steps open in place: agents start off, turn on by switch, and a step can be skipped", async () => {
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
    expect(await screen.findByText("Welcome to Slate")).toBeTruthy();
    const steps = await screen.findByRole("region", { name: /Set up Slate · 0 of 5 done/ });
    const step = (name: RegExp) => within(steps).getByRole("button", { name });
    // The first step is open, with why it matters and the way to do it.
    expect(step(/Add your AI key/).getAttribute("aria-expanded")).toBe("true");
    expect(
      within(steps).getByText(/nothing you write goes to a model until you add one/),
    ).toBeTruthy();
    expect(within(steps).getByRole("button", { name: "Add a key" })).toBeTruthy();

    fireEvent.click(within(steps).getByRole("button", { name: "Skip" }));
    expect(within(steps).getByText("Skipped")).toBeTruthy();
    expect(step(/Choose your background agents/).getAttribute("aria-expanded")).toBe("true");
    const switches = within(steps).getAllByRole("switch");
    expect(switches.map((x) => x.getAttribute("aria-checked"))).toEqual(Array(4).fill("false"));

    fireEvent.click(within(steps).getByRole("switch", { name: "Turn on Duplicate detection" }));
    await waitFor(() =>
      expect(screen.getByRole("region", { name: /Set up Slate · 2 of 5 done/ })).toBeTruthy(),
    );
    // Choosing agents is several choices: the step stays open until Next.
    expect(within(steps).getAllByRole("switch")).toHaveLength(4);
    fireEvent.click(within(steps).getByRole("button", { name: "Next" }));
    expect(step(/Write how you work/).getAttribute("aria-expanded")).toBe("true");
    expect(within(steps).queryAllByRole("switch")).toHaveLength(0);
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
    expect(await within(panel).findByRole("button", { name: /^Kitchen remodel/ })).toBeTruthy();
    expect(within(panel).getByRole("heading", { name: "Home" })).toBeTruthy();
  });
});

describe("unavailable times", () => {
  afterEach(cleanup);

  it("skipping Work this week frees this week on the calendar, and next week it is back", async () => {
    const open = (route: string) =>
      render(<StoryApp params={{ route, desk: { conversation: "none" } }}>{null}</StoryApp>);
    const shaded = () => screen.queryAllByTitle("Work, 9am to 5pm");

    open("/calendar/week");
    await waitFor(() => expect(shaded()).toHaveLength(5));
    cleanup();

    open("/settings/calendars");
    fireEvent.click(await screen.findByRole("button", { name: "Skip Work this week" }));
    expect(await screen.findByText("Skipped this week")).toBeTruthy();
    // The weekly rule is as it was.
    expect(screen.getByRole("button", { name: "Monday" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByRole("button", { name: "Skip Work this week" })).toBeNull();
    cleanup();

    // The skip covers this Monday to Sunday; the week view starts today, so its weekdays
    // after Sunday stay shaded (none when today is Monday).
    const now = new Date();
    const sinceMonday = (now.getDay() + 6) % 7;
    const afterSunday = [...Array(7).keys()].filter((i) => {
      const day = (now.getDay() + i) % 7;
      return i > 6 - sinceMonday && day >= 1 && day <= 5;
    }).length;
    open("/calendar/week");
    await screen.findByRole("button", { name: "Next week" });
    await waitFor(() => expect(screen.queryAllByText("Team standup").length).toBeGreaterThan(0));
    expect(shaded()).toHaveLength(afterSunday);
    fireEvent.click(screen.getByRole("button", { name: "Next week" }));
    await waitFor(() => expect(shaded()).toHaveLength(5));
    cleanup();

    // Taking the skip back shades this week again.
    open("/settings/calendars");
    fireEvent.click(await screen.findByRole("button", { name: /^Stop skipping Work / }));
    await screen.findByRole("button", { name: "Skip Work this week" });
    cleanup();
    open("/calendar/week");
    await waitFor(() => expect(shaded()).toHaveLength(5));
  });
});

describe("bring your own key", () => {
  afterEach(cleanup);

  it("with the agent on but no AI key, Slate points to Settings and Enter adds as typed", async () => {
    const sent = watchSends();
    render(
      <StoryApp params={{ route: "/", desk: { conversation: "none", modelKey: "none" } }}>
        {null}
      </StoryApp>,
    );
    expect(await screen.findByText(/Add your AI key to ask Slate/)).toBeTruthy();
    fireEvent.change(slateBox(), { target: { value: "Buy stamps" } });
    // There is no one to ask, so Enter adds: nothing goes to the agent, which would answer 409.
    fireEvent.keyDown(slateBox(), { key: "Enter" });
    await waitFor(() =>
      expect(useUI.getState().toasts.some((t) => /^Added SLT-/.test(t.message))).toBe(true),
    );
    expect(sent).toEqual([]);
  });
});

describe("finding a task by its key", () => {
  afterEach(() => {
    cleanup();
    act(() => useUI.setState({ palette: null, detailId: null, selectedId: null }));
  });

  it("reads a key however it is typed, and nothing else as one", () => {
    for (const typed of ["SLT-37", "slt-37", " slt 37 ", "slt37", "#37", "37", "037"]) {
      expect(taskKeyIn(typed)).toBe("SLT-37");
    }
    for (const typed of ["", "SLT-", "37 bags", "SLT-3a", "ABC-37", "1234567890", "-37"]) {
      expect(taskKeyIn(typed)).toBeNull();
    }
  });

  async function openPalette(mode: "search" | "commands") {
    render(<StoryApp params={{ route: "/today", desk: { agentClosed: true } }}>{null}</StoryApp>);
    await screen.findByRole("region", { name: "Today" });
    act(() => useUI.getState().setPalette(mode));
    return screen.findByRole("dialog", { name: mode === "search" ? "Search" : "Command palette" });
  }

  it("goes straight to a done task from search, by its key in any case", async () => {
    const dialog = await openPalette("search");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "slt-33" } });
    // Its title has no "33" in it, so only the key finds it; done tasks count.
    await waitFor(() =>
      expect(within(dialog).getAllByRole("option")[0].textContent).toContain(
        "Deploy to an Amp Box",
      ),
    );
    expect(within(dialog).getByText("Go to task")).toBeTruthy();
    fireEvent.keyDown(within(dialog).getByRole("textbox"), { key: "Enter" });
    expect(useUI.getState().detailId).toBe(tid(33));
  });

  it("leads the command palette with the task a bare number names", async () => {
    const dialog = await openPalette("commands");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "17" } });
    await waitFor(() =>
      expect(within(dialog).getAllByRole("option")[0].textContent).toContain(
        "Replace cabinet handles", // canceled
      ),
    );
    fireEvent.keyDown(within(dialog).getByRole("textbox"), { key: "Enter" });
    expect(useUI.getState().detailId).toBe(tid(17));
  });

  it("opens the task when Enter comes before the lookup answers", async () => {
    const dialog = await openPalette("search");
    const box = within(dialog).getByRole("textbox");
    fireEvent.change(box, { target: { value: "SLT-33" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    await waitFor(() => expect(useUI.getState().detailId).toBe(tid(33)));
  });

  it("says when no task has the key", async () => {
    const dialog = await openPalette("search");
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "SLT-999" } });
    await within(dialog).findByText("Nothing matches “SLT-999”");
  });

  it("works from search on a phone", async () => {
    phone = true;
    try {
      render(<StoryApp params={{ route: "/today" }}>{null}</StoryApp>);
      const tabs = await screen.findByRole("navigation", { name: "Main" });
      fireEvent.click(within(tabs).getByRole("button", { name: /More/ }));
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "More" })).getByRole("button", {
          name: "Search",
        }),
      );
      const dialog = await screen.findByRole("dialog", { name: "Search" });
      fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "33" } });
      fireEvent.click(await within(dialog).findByRole("option", { name: /Deploy to an Amp Box/ }));
      expect(useUI.getState().detailId).toBe(tid(33));
    } finally {
      phone = false;
    }
  });
});
