import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useUI } from "../stores/ui";
import { StoryApp } from "../stories/StoryApp";
import { installMockApi, pid, tid } from "../stories/mockApi";
import { DOUBLE_CLICK_MS } from "./InlineEdit";

beforeAll(() => {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as never;
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  window.scrollTo = () => {};
  installMockApi();
});

// Edits still on their way to the mock API, so a late write can't land in the next test.
let inFlight: Promise<unknown>[] = [];

afterEach(async () => {
  await act(() => Promise.allSettled(inFlight));
  inFlight = [];
  cleanup();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200));
});

const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));

async function renderApp(route: string, board = false) {
  render(
    <StoryApp params={{ route, desk: { agentClosed: true, conversation: "none", board } }}>
      {null}
    </StoryApp>,
  );
  await screen.findAllByText("Draft the Q1 roadmap");
  // Let the shell clear its first-render selection before a test sets one.
  await wait(200);
}

const row = (id: string) => document.querySelector(`[data-task-id="${id}"]`) as HTMLElement;
const part = (id: string, name: string) =>
  row(id).querySelector(`[data-edit="${name}"]`) as HTMLElement;

/** Two clicks in a row, as a double-click sends them. */
function doubleClick(el: HTMLElement) {
  fireEvent.click(el, { detail: 1 });
  fireEvent.click(el, { detail: 2 });
  fireEvent.doubleClick(el);
}

/** A double-tap on a phone: two clicks that each count one, and no double-click. */
function doubleTap(el: HTMLElement) {
  fireEvent.click(el, { detail: 1 });
  fireEvent.click(el, { detail: 1 });
}

/** Record the task edits sent to the server. */
function patches() {
  const real = window.fetch;
  const sent: unknown[] = [];
  vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    if (init?.method === "PATCH" && String(input).includes("/tasks/")) {
      sent.push(JSON.parse(String(init.body)));
      const reply = real(input, init);
      inFlight.push(reply);
      return reply;
    }
    return real(input, init);
  });
  return sent;
}

const field = () => screen.getByRole("textbox", { name: /^Title of / }) as HTMLInputElement;

describe("editing an item in place", () => {
  it("double-clicking a title edits it in the row; Enter saves and nothing opens", async () => {
    await renderApp("/all");
    const sent = patches();
    doubleClick(part(tid(24), "title"));
    expect(document.activeElement).toBe(field());
    expect(field().value).toBe("Draft the Q1 roadmap");
    // The caret waits at the end, so typing adds to the title rather than replacing it.
    expect([field().selectionStart, field().selectionEnd]).toEqual([20, 20]);

    fireEvent.change(field(), { target: { value: "Draft the Q2 roadmap " } });
    fireEvent.keyDown(field(), { key: "Enter" });

    expect(screen.queryByRole("textbox", { name: /^Title of / })).toBeNull();
    expect(await within(row(tid(24))).findByText("Draft the Q2 roadmap")).toBeTruthy();
    await waitFor(() => expect(sent).toEqual([{ title: "Draft the Q2 roadmap" }]));
    // The first click's open was called off by the second.
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBeNull();
  });

  it("a single click on the title still opens the item", async () => {
    await renderApp("/all");
    fireEvent.click(part(tid(24), "title"));
    expect(useUI.getState().detailId).toBeNull();
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBe(tid(24));
    expect(screen.queryByRole("textbox", { name: /^Title of / })).toBeNull();
  });

  it("a click elsewhere on the row opens at once, and calls off a title click waiting", async () => {
    await renderApp("/all");
    fireEvent.click(part(tid(24), "title"));
    fireEvent.click(within(row(tid(25))).getByText("SLT-25"));
    expect(useUI.getState().detailId).toBe(tid(25));
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBe(tid(25));
  });

  it("Escape puts the title back and leaves the open item open; clicking away saves", async () => {
    await renderApp("/all");
    const sent = patches();
    act(() => useUI.getState().openDetail(tid(25)));
    doubleClick(part(tid(24), "title"));
    fireEvent.change(field(), { target: { value: "Something else" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(within(row(tid(24))).getByText("Draft the Q1 roadmap")).toBeTruthy();
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBe(tid(25));

    doubleClick(part(tid(24), "title"));
    fireEvent.change(field(), { target: { value: "Roadmap draft" } });
    fireEvent.blur(field());
    expect(await within(row(tid(24))).findByText("Roadmap draft")).toBeTruthy();
    await waitFor(() => expect(sent).toEqual([{ title: "Roadmap draft" }]));
  });

  it("T edits the title of the item under the cursor, and an empty title is not saved", async () => {
    await renderApp("/all");
    const sent = patches();
    act(() => useUI.getState().select(tid(25)));
    fireEvent.keyDown(window, { key: "t" });
    expect(field().value).toBe("Headcount request");
    // Keys typed in the field are text, not shortcuts.
    fireEvent.keyDown(field(), { key: "e" });
    expect(within(row(tid(25))).getByRole("button", { name: /^Complete/ })).toBeTruthy();
    fireEvent.change(field(), { target: { value: "   " } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(within(row(tid(25))).getByText("Headcount request")).toBeTruthy();
    await wait(50);
    expect(sent).toEqual([]);
  });

  it("double-clicking the date, priority, or project opens its menu for that item", async () => {
    await renderApp("/all");
    for (const [name, kind] of [
      ["due", "due"],
      ["priority", "priority"],
      ["project", "project"],
    ] as const) {
      doubleClick(part(tid(24), name));
      expect(useUI.getState().menu).toMatchObject({ kind, taskIds: [tid(24)] });
      act(() => useUI.getState().closeMenu());
    }
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBeNull();
  });

  it("a card on a project's board edits its title in place too, by double-tap", async () => {
    await renderApp(`/projects/${pid(3)}`, true);
    const sent = patches();
    // A card, not a row: it has no button to complete it.
    expect(within(row(tid(25))).queryByRole("button", { name: /^Complete/ })).toBeNull();
    doubleTap(part(tid(25), "title"));
    fireEvent.change(field(), { target: { value: "Headcount ask" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(await within(row(tid(25))).findByText("Headcount ask")).toBeTruthy();
    await waitFor(() => expect(sent).toEqual([{ title: "Headcount ask" }]));
    await wait(DOUBLE_CLICK_MS + 50);
    expect(useUI.getState().detailId).toBeNull();
  });
});
