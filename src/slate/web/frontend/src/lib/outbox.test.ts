import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUI } from "../stores/ui";
import { capture, sendWaiting, useOutbox, watchOutbox } from "./outbox";

const waiting = () => useOutbox.getState().captures;
const kept = () => JSON.parse(localStorage.getItem("slate-outbox") ?? "[]");
const toasts = () => useUI.getState().toasts.map((t) => t.message);

function signedIn(id = "u-1") {
  const qc = new QueryClient();
  qc.setQueryData(["me"], { id });
  return qc;
}

/** The server: answers each quick-add with `reply`, and remembers what it was sent. */
function server(reply: (body: { id: string; text: string }) => Response | Promise<Response>) {
  const sent: { id: string; text: string }[] = [];
  vi.spyOn(window, "fetch").mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    sent.push(body);
    return reply(body);
  });
  return sent;
}

const saved = (body: { id: string }, key = "SLT-4") =>
  new Response(JSON.stringify({ id: body.id, key, label_ids: [] }), { status: 201 });
const refuse = (status: number, detail: string) =>
  new Response(JSON.stringify({ detail }), { status });

describe("a line added by hand", () => {
  // This test environment has no storage of its own.
  beforeEach(() => {
    const held = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => held.get(k) ?? null,
      setItem: (k: string, v: string) => void held.set(k, v),
      removeItem: (k: string) => void held.delete(k),
    });
    useOutbox.setState({ captures: [], unreachable: false });
    useUI.setState({ toasts: [] });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is kept on the device before the server answers, and gone once it has", async () => {
    let answer: (r: Response) => void = () => {};
    const reply = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const sent = server(() => reply);
    capture(signedIn(), { where: "Today", body: { text: "Call Sam fri" } });
    expect(kept().map((c: { body: { text: string } }) => c.body.text)).toEqual(["Call Sam fri"]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(waiting()).toHaveLength(1);

    answer(saved(sent[0]));
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(localStorage.getItem("slate-outbox")).toBeNull();
    expect(toasts()).toEqual(["Added SLT-4 to Today"]);
  });

  it("waits when the server cannot be reached and is sent again as the same item", async () => {
    vi.useFakeTimers();
    let up = false;
    const sent = server((body) => {
      if (!up) throw new TypeError("Failed to fetch");
      return saved(body);
    });
    const qc = signedIn();
    capture(qc, { body: { text: "Call Sam" } });
    capture(qc, { body: { text: "Buy grout" } });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(waiting().map((c) => c.body.text)).toEqual(["Call Sam", "Buy grout"]);

    up = true;
    await vi.advanceTimersByTimeAsync(2000); // its own retry, with no one asking
    expect(waiting()).toEqual([]);
    // Oldest first, and the first line under the id it was first sent with.
    expect(sent.map((b) => b.text)).toEqual(["Call Sam", "Call Sam", "Buy grout"]);
    expect(sent[1].id).toBe(sent[0].id);
    expect(sent[2].id).not.toBe(sent[0].id);
  });

  it("is sent as soon as the server answers anything else, without waiting for the timer", async () => {
    let up = false;
    const sent = server((body) => {
      if (!up) throw new TypeError("Failed to fetch");
      return saved(body);
    });
    const qc = signedIn();
    const stop = watchOutbox(qc);
    capture(qc, { body: { text: "Call Sam" } });
    await vi.waitFor(() => expect(useOutbox.getState().unreachable).toBe(true));
    expect(sent).toHaveLength(1);

    // What the page itself puts in a list says nothing about the server.
    qc.setQueryData(["tasks", {}], []);
    expect(sent).toHaveLength(1);
    up = true;
    await qc.fetchQuery({ queryKey: ["labels"], queryFn: async () => [] });
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(useOutbox.getState().unreachable).toBe(false);
    stop();
  });

  it("is done when the server says an earlier try already saved it", async () => {
    server(() => refuse(409, "An item with this id was already saved"));
    capture(signedIn(), { body: { text: "Call Sam" } });
    await vi.waitFor(() => expect(waiting()).toEqual([]));
    expect(toasts()).toEqual([]);
  });

  it("stays, marked, when the server refuses it, and is not sent again", async () => {
    const sent = server((body) =>
      body.text === "p1 today" ? refuse(422, "The task needs a title") : saved(body),
    );
    const qc = signedIn();
    capture(qc, { body: { text: "p1 today" } });
    capture(qc, { body: { text: "Call Sam" } }); // the line behind it still goes
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await vi.waitFor(() => expect(waiting()).toHaveLength(1));
    expect(waiting()[0]).toMatchObject({ refused: "The task needs a title" });
    await sendWaiting(qc);
    expect(sent).toHaveLength(2);
    expect(toasts()).toContain("Not saved: The task needs a title");
  });

  it("is sent only while the person who typed it is signed in", async () => {
    const sent = server(saved);
    // Left from an earlier visit that ended offline.
    const line = { id: "c-1", owner: "u-1", at: Date.now(), body: { id: "c-1", text: "Mine" } };
    useOutbox.setState({ captures: [line] });
    await sendWaiting(signedIn("u-2"));
    expect(sent).toEqual([]);
    expect(waiting()).toHaveLength(1);
    await sendWaiting(signedIn("u-1"));
    expect(sent.map((b) => b.text)).toEqual(["Mine"]);
    expect(waiting()).toEqual([]);
  });
});
