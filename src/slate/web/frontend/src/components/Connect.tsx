import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { type ActAs, ApiError, type ConsentRequest, api } from "../lib/api";
import { signOut } from "./Palette";
import { Avatar } from "./People";
import { IconCheck, IconClose, Mark } from "./icons";

/**
 * /connect: the person approves or denies an MCP client's OAuth request
 * (routers/oauth.py). GET /oauth/authorize parks the request in a cookie and sends
 * the browser here; Approve or Deny sends it back to the client.
 */

type Problem =
  | "invalid_client"
  | "invalid_redirect"
  | "unavailable"
  | "expired"
  | "rate_limited"
  | "failed";

const PROBLEMS: Record<Problem, { title: string; body: (app: string) => string }> = {
  invalid_client: {
    title: "Slate couldn’t check this app",
    body: () =>
      "The app didn’t identify itself in a way Slate can check, so nothing was connected. Try connecting again from the app. If it keeps happening, the app may not support connecting this way yet. Use an MCP key from Settings instead.",
  },
  invalid_redirect: {
    title: "This request doesn’t add up",
    body: () =>
      "The app asked Slate to send you somewhere it hasn’t listed as its own. Nothing was connected. Only connect apps you started connecting yourself.",
  },
  unavailable: {
    title: "Connecting isn’t available",
    body: () => "This Slate can’t sign apps in right now. Try again later.",
  },
  expired: {
    title: "This request has expired",
    body: (app) =>
      `A connection request lasts 10 minutes and can be answered once. Go back to ${app} and connect again.`,
  },
  rate_limited: {
    title: "Too many connections at once",
    body: () =>
      "You’ve connected 10 apps in the last hour. Wait a little, then connect again from the app.",
  },
  failed: {
    title: "Something went wrong",
    body: () =>
      "Slate couldn’t answer the request. Reload the page, or connect again from the app.",
  },
};

function problemOf(err: unknown): Problem {
  if (!(err instanceof ApiError)) return "failed";
  if (err.status === 404 || err.status === 409) return "expired";
  if (err.status === 429) return "rate_limited";
  return "failed";
}

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

export function Connect() {
  const param = new URLSearchParams(window.location.search).get("error");
  const pageProblem: Problem | null = param
    ? Object.keys(PROBLEMS).includes(param)
      ? (param as Problem)
      : "invalid_client"
    : null;
  const consent = useQuery({
    queryKey: ["oauth-consent"],
    queryFn: api.consent,
    enabled: !pageProblem,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
  const [answer, setAnswer] = useState<"approve" | "deny" | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const expired = useExpired(consent.data?.expires_at);

  useEffect(() => {
    document.title = consent.data
      ? `Connect ${consent.data.client_name} · Slate`
      : "Connect · Slate";
  }, [consent.data]);

  const respond = async (approve: boolean, actAs: ActAs = {}) => {
    if (!consent.data || answer) return;
    setAnswer(approve ? "approve" : "deny");
    try {
      const { redirect_to } = await api.answerConsent(consent.data.id, approve, actAs);
      window.location.assign(redirect_to);
    } catch (err) {
      setAnswer(null);
      setProblem(problemOf(err));
    }
  };

  const app = consent.data?.client_name ?? "the app";
  const shown =
    pageProblem ??
    problem ??
    (consent.error ? problemOf(consent.error) : expired && !answer ? "expired" : null);

  return (
    <main className="flex min-h-full flex-col items-center bg-bg px-4 pb-10 pt-8 sm:pt-[11vh]">
      <a href="/" className="flex items-center gap-2 rounded-md text-ink" aria-label="Slate home">
        <Mark size={26} />
        <span className="text-title font-semibold tracking-[-0.01em]">Slate</span>
      </a>
      <div className="mt-7 w-full max-w-[440px]">
        {shown ? (
          <Notice title={PROBLEMS[shown].title} tone={shown === "expired" ? "quiet" : "alert"}>
            {PROBLEMS[shown].body(app)}
          </Notice>
        ) : !consent.data ? (
          <Loading />
        ) : answer ? (
          <Handoff request={consent.data} approved={answer === "approve"} />
        ) : (
          <Request request={consent.data} onAnswer={respond} />
        )}
      </div>
    </main>
  );
}

/** True once the parked request's ten minutes are up, so a tab left open says so. */
function useExpired(expiresAt: string | undefined): boolean {
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (!expiresAt) return;
    const left = new Date(expiresAt).getTime() - Date.now();
    if (left <= 0) {
      setExpired(true);
      return;
    }
    const t = window.setTimeout(() => setExpired(true), left);
    return () => window.clearTimeout(t);
  }, [expiresAt]);
  return expired;
}

function Card({ children }: { children: ReactNode }) {
  return <section className="overflow-hidden rounded-2xl bg-panel shadow-pop">{children}</section>;
}

function Pair({ name }: { name: string }) {
  return (
    <div className="flex items-center gap-3" aria-hidden>
      <span className="flex h-12 w-12 items-center justify-center rounded-xl border border-line2 bg-raise font-serif text-[24px] text-ink">
        {initial(name)}
      </span>
      <span className="flex items-center gap-1">
        <span className="h-1 w-1 rounded-full bg-line2" />
        <span className="h-1 w-1 rounded-full bg-line2" />
        <span className="h-1 w-1 rounded-full bg-line2" />
      </span>
      <Mark size={48} />
    </div>
  );
}

const NEW = "new";
const CUSTOM = "custom";

/**
 * Who the connection acts as: the agent this client joined before, another agent, or a
 * new one. Changes it makes carry the agent's name, and the agent's queue is its own.
 */
function ActAsField({
  request,
  value,
  name,
  onChange,
  onName,
}: {
  request: ConsentRequest;
  value: string;
  name: string;
  onChange: (v: string) => void;
  onName: (v: string) => void;
}) {
  const agents = request.agents ?? [];
  const shown =
    value === CUSTOM
      ? name.trim() || "New agent"
      : value === NEW
        ? request.client_name
        : (agents.find((a) => a.id === value)?.name ?? request.client_name);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <Avatar name={shown} agent size={20} />
        <select
          aria-label="Act as"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="field h-9 min-w-0 flex-1 truncate font-medium text-ink"
        >
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.id === request.suggested_agent_id ? " (used before)" : ""}
            </option>
          ))}
          {!request.suggested_agent_id && (
            <option value={NEW}>New agent: {request.client_name}</option>
          )}
          <option value={CUSTOM}>New agent named…</option>
        </select>
      </div>
      {value === CUSTOM && (
        <input
          // biome-ignore lint/a11y/noAutofocus: chosen to type a name
          autoFocus
          aria-label="New agent name"
          placeholder="Such as Claude Code (laptop)"
          maxLength={120}
          value={name}
          onChange={(e) => onName(e.target.value)}
          className="field h-9"
        />
      )}
    </div>
  );
}

function Request({
  request,
  onAnswer,
}: {
  request: ConsentRequest;
  onAnswer: (approve: boolean, actAs?: ActAs) => void;
}) {
  const app = request.client_name;
  const [actAs, setActAs] = useState(request.suggested_agent_id ?? NEW);
  const [agentName, setAgentName] = useState("");
  const choice = (): ActAs =>
    actAs === CUSTOM
      ? agentName.trim()
        ? { agent_name: agentName.trim() }
        : {}
      : actAs === NEW
        ? {}
        : { agent_id: actAs };
  return (
    <>
      <Card>
        <div className="px-5 pb-6 pt-6 sm:px-8 sm:pt-8">
          <Pair name={app} />
          <h1 className="mt-6 font-serif text-[28px] leading-[34px] tracking-[-0.012em] text-ink">
            Connect <span className="font-medium">{app}</span> to Slate?
          </h1>
          <p className="mt-2 text-body text-ink2">
            {app} is asking to use your workspace through MCP, as you.
          </p>

          <dl className="mt-5 divide-y divide-line rounded-lg border border-line text-ui">
            <Row label="App">
              <span className="font-medium text-ink">{app}</span>
              <span className="text-ink3"> · {request.client_host}</span>
            </Row>
            <Row label="Returns to">{request.redirect_host}</Row>
            <Row label="Signed in as">
              <span className="font-medium text-ink">{request.account_name}</span>
              {request.account_email && (
                <span className="block truncate text-ink3">{request.account_email}</span>
              )}
            </Row>
            <Row label="Act as">
              <ActAsField
                request={request}
                value={actAs}
                name={agentName}
                onChange={setActAs}
                onName={setAgentName}
              />
              <span className="mt-1.5 block text-meta text-ink3">
                Its changes show this agent’s name, and items assigned to it are its queue.
              </span>
            </Row>
          </dl>

          {request.loopback_only && (
            <p
              role="note"
              className="mt-4 rounded-lg border border-amber/40 bg-amber/10 px-3 py-2.5 text-ui text-ink"
            >
              <span className="font-medium">This app runs on your computer.</span> Any program on it
              could use this name, so approve only if you just started connecting {app}.
            </p>
          )}

          <h2 className="mt-6 text-meta font-medium uppercase tracking-[0.06em] text-ink3">
            {app} will be able to
          </h2>
          <ul className="mt-2.5 space-y-2.5 text-ui text-ink">
            <Can>Read your tasks, projects, areas, and labels.</Can>
            <Can>
              Add and change items. Your Agent mode decides whether changes apply at once or wait
              for you as Pending changes.
            </Can>
            <Can>
              Move items to the Trash, also by your Agent mode. Deleting projects, areas, labels,
              comments, or events always waits for you.
            </Can>
            <Can no>Change settings, manage keys, or apply Pending changes.</Can>
          </ul>
        </div>
        <div className="flex gap-2.5 border-t border-line bg-bg/40 px-5 py-4 sm:px-8">
          <button
            type="button"
            className="btn h-10 flex-1 text-body"
            onClick={() => onAnswer(false)}
          >
            Deny
          </button>
          <button
            type="button"
            className="btn-primary h-10 flex-1 text-body"
            disabled={actAs === CUSTOM && !agentName.trim()}
            onClick={() => onAnswer(true, choice())}
          >
            Approve
          </button>
        </div>
      </Card>
      <p className="mx-auto mt-4 max-w-[400px] text-center text-meta text-ink3">
        Disconnect {app} any time in Settings → API keys. A connection unused for 30 days ends on
        its own. Not {request.account_name}?{" "}
        <button
          type="button"
          onClick={signOut}
          className="text-ink2 underline decoration-ink/30 underline-offset-2 hover:text-ink hover:decoration-ink"
        >
          Sign out
        </button>
      </p>
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 px-3 py-2.5">
      <dt className="w-[92px] shrink-0 text-ink3">{label}</dt>
      <dd className="min-w-0 flex-1 text-ink2">{children}</dd>
    </div>
  );
}

function Can({ children, no = false }: { children: ReactNode; no?: boolean }) {
  return (
    <li className={`flex gap-2.5 ${no ? "text-ink3" : ""}`}>
      <span
        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${
          no ? "bg-ink/[0.06] text-ink3" : "bg-done/15 text-done"
        }`}
      >
        {no ? <IconClose size={10} /> : <IconCheck size={11} />}
      </span>
      <span>
        {no && <span className="sr-only">Can’t: </span>}
        {children}
      </span>
    </li>
  );
}

function Handoff({ request, approved }: { request: ConsentRequest; approved: boolean }) {
  return (
    <Card>
      <div className="px-5 py-8 sm:px-8">
        <Pair name={request.client_name} />
        <h1 className="mt-6 font-serif text-[24px] leading-[30px] text-ink">
          {approved ? `Connected ${request.client_name}` : "Not connected"}
        </h1>
        <p className="mt-2 flex items-center gap-2 text-body text-ink2" aria-live="polite">
          Returning you to {request.redirect_host}
          <span className="caret caret-live" aria-hidden />
        </p>
      </div>
    </Card>
  );
}

function Notice({
  title,
  tone,
  children,
}: {
  title: string;
  tone: "quiet" | "alert";
  children: ReactNode;
}) {
  return (
    <Card>
      <div className="px-5 py-7 sm:px-8 sm:py-8" role={tone === "alert" ? "alert" : undefined}>
        <span
          className={`flex h-10 w-10 items-center justify-center rounded-full ${
            tone === "alert" ? "bg-red/10 text-red" : "bg-ink/[0.06] text-ink2"
          }`}
          aria-hidden
        >
          <IconClose size={18} />
        </span>
        <h1 className="mt-5 font-serif text-[24px] leading-[30px] text-ink">{title}</h1>
        <p className="mt-2 text-body text-ink2">{children}</p>
        <a href="/" className="btn mt-6 h-10 w-full text-body sm:w-auto">
          Open Slate
        </a>
      </div>
    </Card>
  );
}

function Loading() {
  return (
    <Card>
      <div className="px-5 py-6 sm:px-8 sm:py-8" aria-busy>
        <div className="flex items-center gap-3">
          <div className="skel h-12 w-12 rounded-xl" />
          <div className="skel h-12 w-12 rounded-xl" />
        </div>
        <div className="skel mt-6 h-8 w-3/4" />
        <div className="skel mt-3 h-5 w-full" />
        <div className="skel mt-5 h-[132px] w-full rounded-lg" />
        <div className="skel mt-6 h-24 w-full" />
      </div>
    </Card>
  );
}
