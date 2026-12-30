import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { routeTree } from "../routeTree.gen";
import { installMockApi, resetMockApi } from "../stories/mockApi";

const HEADLINE = "Write it down. Slate puts it in its place.";

beforeAll(() => {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) as never;
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  installMockApi();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise((r) => setTimeout(r, 200));
});

function app(path: string) {
  resetMockApi("demo");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const history = createMemoryHistory({ initialEntries: [path] });
  const router = createRouter({ routeTree, history, context: { queryClient } });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

/** The server answers /api/me with 401, as it does for a visitor with no session. */
function signedOut() {
  const mock = window.fetch;
  return vi.spyOn(window, "fetch").mockImplementation((input, init) => {
    const url = new URL(String(input), window.location.href);
    if (url.pathname === "/api/me") {
      return Promise.resolve(
        new Response(JSON.stringify({ detail: "Not signed in" }), { status: 401 }),
      );
    }
    return mock(input, init);
  });
}

describe("the landing page", () => {
  it("is what a visitor with no session sees, on any path, instead of the sign-in redirect", async () => {
    signedOut();
    app("/today");
    expect(await screen.findByRole("heading", { level: 1, name: HEADLINE })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    const signIn = screen.getAllByRole("link", { name: "Sign in" })[0];
    expect(signIn.getAttribute("href")).toMatch(/^\/auth\/signin/);
  });

  it("stays out of the way of someone signed in", async () => {
    app("/today");
    expect(await screen.findByRole("navigation", { name: "Main" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: HEADLINE })).toBeNull();
  });

  it("sends a request with the hidden field empty, and says where the answer goes", async () => {
    signedOut();
    app("/");
    await screen.findByRole("heading", { level: 1, name: HEADLINE });
    const send = vi.spyOn(window, "fetch");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ada Lovelace" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: " ada@example.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Request access" }));
    expect(await screen.findByText("Request sent.")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("ada@example.com.");
    const [, init] =
      send.mock.calls.find(([u]) => String(u).endsWith("/api/access-requests")) ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "Ada Lovelace",
      email: "ada@example.com",
      note: "",
      website: "",
    });
  });

  it("shows the server's reason when there have been too many requests", async () => {
    signedOut();
    app("/");
    await screen.findByRole("heading", { level: 1, name: HEADLINE });
    const mock = window.fetch;
    vi.spyOn(window, "fetch").mockImplementation((input, init) =>
      String(input).endsWith("/api/access-requests")
        ? Promise.resolve(
            new Response(JSON.stringify({ detail: "Too many requests from here." }), {
              status: 429,
            }),
          )
        : mock(input, init),
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bo" } });
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "bo@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Request access" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("Too many requests from here."),
    );
    expect(screen.queryByText("Request sent.")).toBeNull();
  });
});
