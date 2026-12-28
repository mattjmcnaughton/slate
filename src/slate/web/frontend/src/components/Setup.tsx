import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { type BackgroundAgent, api } from "../lib/api";
import { useGo } from "../lib/nav";
import { type PushState, enablePush, pushKey, pushState } from "../lib/push";
import {
  qk,
  useAgentSettings,
  useAgents,
  useMcpAgents,
  useMe,
  usePatchAgent,
  usePatchAgentSettings,
} from "../lib/queries";
import { useDesk } from "../stores/desk";
import { EXPLAIN } from "./Notifications";
import { Switch } from "./Switch";
import { IconChevron, StatusIcon } from "./icons";

interface Step {
  key: string;
  label: string;
  /** Why it is worth doing, in a sentence or two, and what it sends where. */
  why: string;
  done: boolean;
  /** What to do about it, shown under the reason while the step is open. */
  action: React.ReactNode;
  /** Several choices, not one: it stays open once done, until Next. */
  stays?: boolean;
}

/** Reminders on this device: on, off, or not something this server or browser can do. */
function useReminders(userId: string | undefined) {
  const [state, setState] = useState<PushState | "none">();
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([pushKey(), pushState(userId)]).then(([k, s]) => {
      if (!live) return;
      setKey(k);
      setState(k === null ? "none" : s);
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return { state, key, setState };
}

function Go({ to, children }: { to: string; children: React.ReactNode }) {
  const go = useGo();
  return (
    <button type="button" className="btn" onClick={() => go(to)}>
      {children}
    </button>
  );
}

/** The background agents, each with what it does and its own switch. They start off. */
function AgentSwitches({ agents, hasKey }: { agents: BackgroundAgent[]; hasKey: boolean }) {
  const patch = usePatchAgent();
  return (
    <div className="w-full">
      <ul className="border-y border-line/70">
        {agents.map((a) => (
          <li
            key={a.key}
            className="flex items-center gap-3 border-b border-line/70 py-2 last:border-b-0"
          >
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium text-ink">{a.name}</div>
              <div className="text-meta text-ink3">{a.does}</div>
            </div>
            <Switch
              label={`Turn on ${a.name}`}
              on={a.enabled}
              onChange={(enabled) => patch.mutate({ key: a.key, enabled })}
            />
          </li>
        ))}
      </ul>
      {!hasKey && agents.some((a) => a.uses_model) && (
        <p className="mt-2 text-meta text-ink3">
          All but duplicate detection wait for your AI key before they run.
        </p>
      )}
    </div>
  );
}

/**
 * What is left to set up, in the order it pays off. Null while the answers are still
 * loading, so the list never flashes steps that are done.
 */
function useSteps(): Step[] | null {
  const agent = useAgentSettings().data;
  const patchAgent = usePatchAgentSettings();
  const me = useMe().data;
  const reminders = useReminders(me?.id);
  const calendars = useQuery({ queryKey: qk.calendarAccounts, queryFn: api.calendarAccounts });
  const clients = useMcpAgents().data;
  const agents = useAgents().data;
  const [busy, setBusy] = useState(false);
  if (!agent || reminders.state === undefined || !calendars.data || !clients || !agents) {
    return null;
  }

  const hasKey = agent.has_model_key !== false;
  const steps: Step[] = [
    hasKey
      ? {
          key: "key",
          label: "Turn Slate on",
          why: "Your AI key is saved. With Slate on, Enter in the box below asks it, and it can take voice memos and read screenshots. It drafts changes and waits for you to apply them.",
          done: agent.enabled,
          action: (
            <button
              type="button"
              className="btn-agent"
              onClick={() => patchAgent.mutate({ enabled: true })}
            >
              Turn Slate on
            </button>
          ),
        }
      : {
          key: "key",
          label: "Add your AI key",
          why: "Slate answers with your own key, from OpenRouter or any OpenAI-compatible provider. It is stored encrypted, and nothing you write goes to a model until you add one. Without a key, everything still works by hand.",
          done: false,
          action: <Go to="/settings/agents">Add a key</Go>,
        },
  ];
  if (agents.length > 0) {
    steps.push({
      key: "agents",
      label: "Choose your background agents",
      why: "These work on their own after you add things, and put what they would change in Review for you to apply. They start off: turn on the ones you want. Settings has how much each may do by itself.",
      done: agents.some((a) => a.enabled),
      action: <AgentSwitches agents={agents} hasKey={hasKey} />,
      stays: true,
    });
  }
  steps.push({
    key: "rules",
    label: "Write how you work",
    why: "Where things go and what counts as urgent, in your own words. Slate and the triage agent read it before every change they draft.",
    done: agent.instructions.trim() !== "",
    action: <Go to="/settings/rules">Write it</Go>,
  });
  const push = reminders.state;
  if (push !== "none" && push !== "unsupported") {
    const explain = EXPLAIN[push];
    steps.push({
      key: "reminders",
      label:
        push === "needs_home_screen"
          ? "Add Slate to your Home Screen for reminders"
          : "Turn on reminders for this device",
      why: explain ?? "A notification on this device when an item's time comes.",
      done: push === "on",
      action: explain ? null : (
        <button
          type="button"
          className="btn"
          disabled={busy || !me || !reminders.key}
          onClick={async () => {
            setBusy(true);
            try {
              reminders.setState(await enablePush(reminders.key ?? "", me?.id ?? ""));
            } finally {
              setBusy(false);
            }
          }}
        >
          Turn on reminders
        </button>
      ),
    });
  }
  if (calendars.data.available) {
    steps.push({
      key: "calendar",
      label: "Connect your calendar",
      why: "Fastmail or any CalDAV calendar. Your events show beside your items, and items with a time can go on your calendar.",
      done: calendars.data.accounts.length > 0,
      action: <Go to="/settings/calendars">Connect a calendar</Go>,
    });
  }
  steps.push({
    key: "mcp",
    label: "Connect Claude or another MCP client",
    why: "Other agents can read and add to Slate with the same tools Slate uses. What they draft waits in Review like everything else.",
    done: clients.length > 0,
    action: <Go to="/settings/agents">Connect a client</Go>,
  });
  return steps;
}

/** Nothing is set up yet: the account is new, and Slate says hello before anything else. */
export function useFirstRun(): boolean {
  const steps = useSteps();
  const skipped = useDesk((s) => s.setupSkipped);
  return steps !== null && skipped.length === 0 && steps.every((s) => !s.done);
}

/**
 * Slate's column, until Slate is set up: the few things worth doing first, in order.
 * One step is open at a time, with why it matters and the way to do it, here where it
 * is a switch or a button and in Settings where it is a form. A step can be skipped.
 * The list goes away for good when every step is done or skipped, or on Hide.
 */
export function SetupSteps() {
  const steps = useSteps();
  const skipped = useDesk((s) => s.setupSkipped);
  // The open step. undefined until the steps load, then the first still to do.
  const [open, setOpen] = useState<string | null>();
  const hide = () => useDesk.getState().setSetupHidden(true);
  const left = steps?.filter((s) => !s.done && !skipped.includes(s.key)) ?? [];
  const allDone = steps !== null && left.length === 0;
  const after = (key: string | null | undefined) => left.find((s) => s.key !== key)?.key ?? null;
  const current = steps?.find((s) => s.key === open);
  // A step done with one action makes way for the next one.
  const moveOn = steps !== null && (open === undefined || (current?.done && !current.stays));
  // biome-ignore lint/correctness/useExhaustiveDependencies: after reads this render's steps
  useEffect(() => {
    if (moveOn) setOpen(after(open));
  }, [moveOn, open]);
  useEffect(() => {
    if (allDone && !current?.stays) useDesk.getState().setSetupHidden(true);
  }, [allDone, current?.stays]);
  if (!steps || (allDone && !current?.stays)) return null;
  return (
    <section aria-labelledby="setup-title" className="mt-5">
      <div className="flex items-center">
        <h2 id="setup-title" className="flex-1 text-meta font-medium text-ink3">
          Set up Slate · {steps.length - left.length} of {steps.length} done
        </h2>
        <button type="button" className="btn-ghost btn-sm -mr-2" onClick={hide}>
          Hide
        </button>
      </div>
      <ul className="mt-1">
        {steps.map((s) => {
          const skip = !s.done && skipped.includes(s.key);
          const isOpen = open === s.key;
          const opens = !s.done || s.stays;
          const row = (
            <>
              <StatusIcon status={s.done ? "done" : skip ? "canceled" : "todo"} />
              <span
                className={`min-w-0 flex-1 truncate text-ui ${
                  s.done || skip ? "text-ink3" : isOpen ? "font-medium text-ink" : "text-ink"
                } ${s.done ? "line-through" : ""}`}
              >
                {s.label}
              </span>
              {skip && <span className="text-meta text-ink3">Skipped</span>}
            </>
          );
          const rowClass =
            "-mx-2 flex min-h-[44px] w-[calc(100%+16px)] items-center gap-2.5 rounded-md px-2 text-left desk:min-h-[34px]";
          return (
            <li key={s.key}>
              {opens ? (
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : s.key)}
                  className={`${rowClass} hover:bg-hover`}
                >
                  {row}
                  <IconChevron
                    size={14}
                    className={`shrink-0 text-ink3 transition-transform duration-quick ease-snap ${
                      isOpen ? "rotate-90" : ""
                    }`}
                  />
                </button>
              ) : (
                <div className={rowClass}>{row}</div>
              )}
              {isOpen && (
                <div className="pb-3 pl-[26px] pt-0.5">
                  <p className="max-w-[52ch] text-ui leading-[20px] text-ink2">{s.why}</p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {s.action}
                    {s.done ? (
                      <button type="button" className="btn" onClick={() => setOpen(after(s.key))}>
                        {left.length ? "Next" : "Done"}
                      </button>
                    ) : (
                      !skip && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => {
                            useDesk.getState().skipSetup(s.key);
                            setOpen(after(s.key));
                          }}
                        >
                          Skip
                        </button>
                      )
                    )}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
