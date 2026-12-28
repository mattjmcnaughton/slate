import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_AGE_MS, forgetLists, keepLists, restoreLists } from "./persist";

const ME = { id: "u-1", name: "Me" };
const client = () => new QueryClient({ defaultOptions: { queries: { gcTime: MAX_AGE_MS } } });
/** Leaving the page writes whatever is waiting. */
const leave = () => window.dispatchEvent(new Event("pagehide"));

function used(build = "b1") {
  const qc = client();
  keepLists(qc, build, null);
  qc.setQueryData(["me"], ME);
  qc.setQueryData(["tasks", { inbox: true }], [{ id: "t-1", title: "Call Sam" }]);
  qc.setQueryData(["agenda", 1], { today: "2026-11-21", overdue: [], days: [] });
  qc.setQueryData(["task", "t-1"], { id: "t-1", title: "Call Sam" });
  qc.setQueryData(["conversation"], [{ role: "owner", content: "private" }]);
  qc.setQueryData(["api-keys"], [{ id: "k-1" }]);
  leave();
  return qc;
}

describe("the lists kept on this device", () => {
  // This test environment has no storage of its own.
  beforeEach(() => {
    const held = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => void held.set(k, v),
      removeItem: (k: string) => void held.delete(k),
    });
  });

  it("open the next visit on the lists, and keep nothing else", () => {
    used();
    const qc = client();
    expect(restoreLists(qc, "b1")).toBe("u-1");
    expect(qc.getQueryData(["tasks", { inbox: true }])).toEqual([{ id: "t-1", title: "Call Sam" }]);
    expect(qc.getQueryData(["agenda", 1])).toMatchObject({ today: "2026-11-21" });
    expect(qc.getQueryData(["task", "t-1"])).toBeUndefined();
    expect(qc.getQueryData(["conversation"])).toBeUndefined();
    expect(qc.getQueryData(["api-keys"])).toBeUndefined();
    expect(localStorage.getItem("slate-lists")).not.toContain("private");
  });

  it("are dropped by a new build, by age, and when forgotten", () => {
    used();
    expect(restoreLists(client(), "b2")).toBeNull();
    expect(localStorage.getItem("slate-lists")).toBeNull();

    used();
    const late = client();
    expect(restoreLists(late, "b1", Date.now() + MAX_AGE_MS + 1000)).toBeNull();
    expect(late.getQueryData(["tasks", { inbox: true }])).toBeUndefined();

    used();
    forgetLists();
    expect(restoreLists(client(), "b1")).toBeNull();
  });

  it("stay dropped while the page leaves for the sign-in page", () => {
    const qc = used();
    forgetLists();
    qc.setQueryData(["tasks", { inbox: true }], [{ id: "t-2", title: "Landed late" }]);
    leave();
    expect(localStorage.getItem("slate-lists")).toBeNull();
  });

  it("are not shown to someone else who is signed in now", () => {
    used();
    const qc = client();
    keepLists(qc, "b1", restoreLists(qc, "b1"));
    expect(qc.getQueryData(["tasks", { inbox: true }])).toBeDefined();
    // The server answers /api/me as another account.
    qc.setQueryData(["me"], { id: "u-2", name: "You" });
    expect(qc.getQueryData(["tasks", { inbox: true }])).toBeUndefined();
    expect(qc.getQueryData(["agenda", 1])).toBeUndefined();
    expect(qc.getQueryData(["me"])).toEqual({ id: "u-2", name: "You" });
    expect(localStorage.getItem("slate-lists") ?? "").not.toContain("Call Sam");
  });

  it("are not kept before anyone is known to be signed in", () => {
    const qc = client();
    keepLists(qc, "b1", null);
    qc.setQueryData(["tasks", {}], [{ id: "t-9" }]);
    leave();
    // Earlier tests' clients are still listening and may write theirs; this one must not.
    expect(localStorage.getItem("slate-lists") ?? "").not.toContain("t-9");
  });
});
