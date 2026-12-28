import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useUI } from "../stores/ui";
import { StoryApp } from "../stories/StoryApp";
import { installMockApi, tid } from "../stories/mockApi";

// A key built from a task's UUID instead of its per-workspace number.
const UUID_KEY = /SLT-[0-9a-f]{8}-/;

beforeAll(() => {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as never;
  Element.prototype.scrollIntoView = () => {};
  window.scrollTo = () => {};
  installMockApi();
});

// Unmount and let the mock API's in-flight replies land before jsdom goes away.
afterAll(async () => {
  cleanup();
  await new Promise((r) => setTimeout(r, 200));
});

async function renderApp(route: string) {
  const view = render(<StoryApp params={{ route, desk: { agentClosed: true } }}>{null}</StoryApp>);
  // Let the shell clear its first-render selection before a test sets one.
  await act(() => new Promise((r) => setTimeout(r, 200)));
  return view;
}

describe("task keys", () => {
  it("All items, the footer, and the detail pane show SLT-n, not the id", async () => {
    const { container } = await renderApp("/all");
    await screen.findByText("Draft the Q1 roadmap");
    const row = container.querySelector(`[data-task-id="${tid(24)}"]`) as HTMLElement;
    expect(within(row).getByText("SLT-24")).toBeTruthy();

    act(() => useUI.setState({ selectedId: tid(24) }));
    expect(within(screen.getByRole("contentinfo")).getByText("SLT-24")).toBeTruthy();

    act(() => useUI.setState({ detailId: tid(24) }));
    const detail = await screen.findByRole("complementary", { name: "Task detail" });
    expect(within(detail).getByText("SLT-24")).toBeTruthy();

    expect(container.textContent).not.toMatch(UUID_KEY);
  });
});
