import { useEffect, useState } from "react";
import board from "../assets/landing/board.webp";
import drafts from "../assets/landing/drafts.webp";
import quickAdd from "../assets/landing/quick-add.webp";
import today from "../assets/landing/today-slate.webp";
import upcoming from "../assets/landing/upcoming.webp";
import { ApiError, api, signInUrl } from "../lib/api";
import { Mark } from "./icons";

// What a visitor who is not signed in sees: what Slate is, real screens from it, one call
// to action (request access), and a way in for people who already have it. The workspace
// draws this instead of sending a stranger straight to the sign-in provider.

/** A line written on the slate: plain text, and the parts Slate understood. */
type Part = { text: string; parsed?: boolean };
type Line = { parts: Part[]; chips: string[] };

const LINES: Line[] = [
  {
    parts: [
      { text: "Call the dentist " },
      { text: "tue 3pm", parsed: true },
      { text: " " },
      { text: "#Health", parsed: true },
      { text: " " },
      { text: "p2", parsed: true },
    ],
    chips: ["Tue 3pm", "Health", "High priority"],
  },
  {
    parts: [
      { text: "Water the ferns " },
      { text: "every sat", parsed: true },
      { text: " " },
      { text: "#Home", parsed: true },
    ],
    chips: ["Every Saturday", "Home"],
  },
  {
    parts: [
      { text: "Draft the Q1 roadmap " },
      { text: "fri 9am", parsed: true },
      { text: " " },
      { text: "@deep-work", parsed: true },
    ],
    chips: ["Fri 9am", "deep-work"],
  },
];

const lengthOf = (line: Line) => line.parts.reduce((n, p) => n + p.text.length, 0);
const TOTAL = LINES.reduce((n, l) => n + lengthOf(l), 0);
const CHAR_MS = 38;
const PAUSE_MS = 650;

/** Characters written so far, across every line. Written once, then it rests. */
function useWriting(): number {
  const still =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const [written, setWritten] = useState(still ? TOTAL : 0);
  useEffect(() => {
    if (written >= TOTAL) return;
    // Pause at the end of each line, while Slate "reads" it.
    let end = 0;
    const atEnd = LINES.some((l) => {
      end += lengthOf(l);
      return written === end;
    });
    const t = window.setTimeout(() => setWritten((n) => n + 1), atEnd ? PAUSE_MS : CHAR_MS);
    return () => window.clearTimeout(t);
  }, [written]);
  return written;
}

/** The hero: Slate's own capture box, written on in chalk, with what it understood in marigold. */
function ChalkSlate() {
  const written = useWriting();
  let before = 0;
  return (
    <div
      className="relative rounded-2xl bg-slate p-5 text-chalk shadow-float ring-1 ring-slate-line sm:p-7"
      role="img"
      aria-label="Three lines typed into Slate, each turned into a dated, filed item: Call the dentist on Tuesday at 3pm in Health, water the ferns every Saturday at Home, draft the Q1 roadmap on Friday at 9am."
    >
      <ol className="space-y-5" aria-hidden>
        {LINES.map((line, i) => {
          const start = before;
          before += lengthOf(line);
          const shown = Math.max(0, Math.min(written - start, lengthOf(line)));
          if (shown === 0 && i > 0) return <li key={line.chips[0]} className="h-[52px]" />;
          const done = shown === lengthOf(line);
          let left = shown;
          return (
            <li key={line.chips[0]} className="min-h-[52px]">
              <p className="text-[17px] leading-7 sm:text-[19px]">
                {line.parts.map((p, j) => {
                  const text = p.text.slice(0, Math.max(0, left));
                  left -= p.text.length;
                  if (!text) return null;
                  return p.parsed && done ? (
                    <span
                      // biome-ignore lint/suspicious/noArrayIndexKey: a fixed line, never reordered
                      key={j}
                      className="rounded-[4px] bg-accent/25 px-0.5 text-accent transition-colors duration-quick"
                    >
                      {text}
                    </span>
                  ) : (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a fixed line, never reordered
                    <span key={j}>{text}</span>
                  );
                })}
                {!done && <span className="caret caret-live ml-0.5" />}
              </p>
              <div
                className={`mt-1.5 flex flex-wrap gap-1.5 transition-opacity duration-pane ${
                  done ? "opacity-100" : "opacity-0"
                }`}
              >
                {line.chips.map((c) => (
                  <span
                    key={c}
                    className="rounded-md border border-slate-line px-1.5 text-meta leading-5 text-chalk2"
                  >
                    {c}
                  </span>
                ))}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Shot({ src, alt, className = "" }: { src: string; alt: string; className?: string }) {
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className={`block w-full rounded-xl bg-panel ring-1 ring-line ${className}`}
      style={{ boxShadow: "var(--shadow)" }}
    />
  );
}

const FEATURES = [
  {
    title: "Type it the way you would say it",
    body: "One line sets the day, the time, the project, the label, and the priority as you type. Repeats such as every tue or every 3 days work the same way.",
    src: quickAdd,
    alt: "Quick add turning “Write the launch post fri 9am #Slate @deep-work p2” into a task due Friday at 9am in the Slate project, labeled deep-work, high priority",
  },
  {
    title: "Slate drafts, you decide",
    body: "Hand the assistant a brain dump, a screenshot, or a voice memo. It drafts the changes and waits: apply or dismiss each one. Anything you let it do on its own stays in Review with an Undo.",
    src: drafts,
    narrow: true,
    alt: "The assistant column with two drafted tasks, each with Dismiss and Apply buttons",
  },
  {
    title: "Today, the weeks ahead, and your calendar",
    body: "Tasks and appointments share one list, with repeats shown on the days they fall. Slate keeps a calendar in step over CalDAV, such as Fastmail, so the plan shows up on your phone too.",
    src: upcoming,
    alt: "Upcoming: overdue items, then today, tomorrow, and Friday, with a daily repeat shown faintly",
  },
  {
    title: "Projects as a list or a board",
    body: "Group projects into areas, give them target dates, and break work into subtasks. Switch any project between a list and a board.",
    src: board,
    alt: "The Kitchen refresh project as a board with Backlog, Todo, In progress, and Done columns",
  },
];

type FormState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent"; email: string }
  | { kind: "error"; message: string };

function RequestAccess() {
  const [state, setState] = useState<FormState>({ kind: "idle" });
  if (state.kind === "sent") {
    return (
      <div role="status" className="rounded-xl bg-panel p-6 ring-1 ring-line sm:p-8">
        <p className="font-serif text-heading">Request sent.</p>
        <p className="mt-2 text-body text-ink2">
          Every request is read by a person. If there is room, an invitation goes to{" "}
          <span className="font-medium text-ink">{state.email}</span>.
        </p>
      </div>
    );
  }
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const field = (name: string) => String(data.get(name) ?? "");
    setState({ kind: "sending" });
    try {
      await api.requestAccess({
        name: field("name"),
        email: field("email"),
        note: field("note"),
        website: field("website"),
      });
      setState({ kind: "sent", email: field("email").trim() });
    } catch (err) {
      setState({
        kind: "error",
        message:
          err instanceof ApiError && err.status === 429
            ? err.message
            : err instanceof ApiError && err.status === 422
              ? "Check your name and email address, then send it again."
              : "The request did not go through. Check your connection and send it again.",
      });
    }
  };
  const label = "block text-ui font-medium text-ink2";
  const input =
    "mt-1.5 block w-full rounded-md border border-line2 bg-raise px-3 text-body text-ink outline-none focus:border-ink/60";
  return (
    <form onSubmit={submit} className="rounded-xl bg-panel p-6 ring-1 ring-line sm:p-8">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className={label}>
          Name
          <input
            name="name"
            required
            maxLength={120}
            autoComplete="name"
            className={`${input} h-11`}
          />
        </label>
        <label className={label}>
          Email
          <input
            name="email"
            type="email"
            required
            maxLength={254}
            autoComplete="email"
            className={`${input} h-11`}
          />
        </label>
      </div>
      <label className={`${label} mt-4`}>
        How do you plan your days now? <span className="font-normal text-ink3">Optional</span>
        <textarea
          name="note"
          rows={3}
          maxLength={1000}
          className={`${input} resize-none py-2.5 leading-6`}
        />
      </label>
      {/* People never see this field. A form that fills it in is a bot. */}
      <div aria-hidden className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <label>
          Website
          <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="submit"
          className="btn-primary h-11 px-5 text-body"
          disabled={state.kind === "sending"}
        >
          {state.kind === "sending" ? "Sending…" : "Request access"}
        </button>
        {state.kind === "error" && (
          <p role="alert" className="text-ui text-red">
            {state.message}
          </p>
        )}
      </div>
    </form>
  );
}

export default function Landing() {
  // From /welcome, signing in goes to the workspace rather than back to this page.
  const signIn = window.location.pathname.startsWith("/welcome") ? "/auth/signin" : signInUrl();
  useEffect(() => {
    const was = document.title;
    document.title = "Slate: write it down, and it lands in its place";
    // A link to /welcome#request lands on the form: the page draws after the browser
    // looked for the anchor, so look again.
    if (window.location.hash === "#request") document.getElementById("request")?.scrollIntoView();
    return () => {
      document.title = was;
    };
  }, []);
  return (
    <div className="scroll-thin h-full overflow-y-auto bg-bg text-ink">
      <header className="mx-auto flex max-w-[1180px] items-center gap-2.5 px-5 py-5 sm:px-8">
        <Mark size={26} />
        <span className="text-title font-semibold tracking-[-0.01em]">Slate</span>
        <a href={signIn} className="btn-ghost ml-auto text-body">
          Sign in
        </a>
      </header>

      <main>
        <section className="mx-auto grid max-w-[1180px] items-center gap-10 px-5 pb-14 pt-8 sm:px-8 md:grid-cols-[1.05fr_1fr] md:gap-14 md:pb-20 md:pt-14">
          <div>
            <h1
              className="font-serif font-normal leading-[1.04] tracking-[-0.02em] text-ink"
              style={{
                fontSize: "clamp(42px, 5.6vw, 68px)",
                fontOpticalSizing: "auto",
                textWrap: "balance",
              }}
            >
              Write it down. Slate puts it in its place.
            </h1>
            <p className="mt-6 max-w-[34rem] font-serif text-[19px] leading-[1.6] text-ink2">
              Slate is a planner for your tasks and appointments. Type a line the way you would say
              it, and it lands on the right day, in the right project, and on your calendar. An
              assistant drafts changes, and nothing happens until you say so.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-3">
              <a href="#request" className="btn-primary h-12 px-6 text-body">
                Request access
              </a>
              <span className="text-body text-ink3">
                Already invited?{" "}
                <a
                  href={signIn}
                  className="font-medium text-ink underline decoration-line2 underline-offset-4 hover:decoration-ink"
                >
                  Sign in
                </a>
              </span>
            </div>
          </div>
          <ChalkSlate />
        </section>

        <section className="mx-auto max-w-[1240px] px-3 sm:px-8">
          <Shot
            src={today}
            alt="Slate's Today list beside the assistant, which has drafted two new tasks waiting to be applied"
            className="rounded-2xl"
          />
        </section>

        <section className="mx-auto max-w-[1180px] px-5 py-16 sm:px-8 md:py-24">
          <div className="space-y-16 md:space-y-24">
            {FEATURES.map((f, i) => (
              <article
                key={f.title}
                className={`grid items-center gap-6 md:gap-14 ${
                  i % 2 && !f.narrow
                    ? "md:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]"
                    : "md:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
                }`}
              >
                <div className={i % 2 ? "md:order-2" : ""}>
                  <h2 className="font-serif text-[30px] font-normal leading-[1.15] tracking-[-0.012em] sm:text-[34px]">
                    {f.title}
                  </h2>
                  <p className="mt-3 max-w-[30rem] text-body leading-[1.65] text-ink2 sm:text-[16px]">
                    {f.body}
                  </p>
                </div>
                <Shot
                  src={f.src}
                  alt={f.alt}
                  className={`${i % 2 ? "md:order-1" : ""} ${f.narrow ? "mx-auto max-w-[440px]" : ""}`}
                />
              </article>
            ))}
          </div>

          <ul className="mt-20 grid gap-x-10 gap-y-4 border-t border-line pt-8 text-body leading-[1.6] text-ink2 md:grid-cols-3">
            <li>
              <span className="font-medium text-ink">Keyboard first.</span> C adds, J and K move,
              and Ctrl+K reaches every view and command.
            </li>
            <li>
              <span className="font-medium text-ink">Works with your agents.</span> Claude Code and
              other MCP clients use the same tools, under the same rules.
            </li>
            <li>
              <span className="font-medium text-ink">Yours to take.</span> Export everything as one
              file, or run your own copy: Slate is open source.
            </li>
          </ul>
        </section>

        <section id="request" className="scroll-mt-6 border-t border-line bg-hover/50">
          <div className="mx-auto grid max-w-[1180px] gap-8 px-5 py-16 sm:px-8 md:grid-cols-[5fr_7fr] md:gap-14 md:py-24">
            <div>
              <h2 className="font-serif text-[34px] font-normal leading-[1.12] tracking-[-0.012em] sm:text-[40px]">
                Request access
              </h2>
              <p className="mt-4 max-w-[28rem] text-body leading-[1.65] text-ink2 sm:text-[16px]">
                Slate is small and invite-only for now. Leave your name and email, and a line about
                how you plan if you like. Invitations go out by email.
              </p>
            </div>
            <RequestAccess />
          </div>
        </section>
      </main>

      <footer className="mx-auto flex max-w-[1180px] flex-wrap items-center gap-x-6 gap-y-2 px-5 py-8 text-ui text-ink3 sm:px-8">
        <span className="flex items-center gap-2">
          <Mark size={18} />
          Slate
        </span>
        <a
          href="https://github.com/mattjmcnaughton/slate"
          className="hover:text-ink"
          rel="noreferrer"
        >
          Source on GitHub
        </a>
        <a href={signIn} className="ml-auto hover:text-ink">
          Sign in
        </a>
      </footer>
    </div>
  );
}
