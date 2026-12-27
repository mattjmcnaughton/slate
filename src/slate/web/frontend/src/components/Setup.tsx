import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useGo } from "../lib/nav";
import { type PushState, pushKey, pushState } from "../lib/push";
import { qk, useAgentSettings, useMcpAgents, useMe } from "../lib/queries";
import { useDesk } from "../stores/desk";
import { StatusIcon } from "./icons";

interface Step {
  key: string;
  label: string;
  hint: string;
  to: string;
  done: boolean;
}

/** Reminders on this device: on, off, or not something this server or browser can do. */
function useReminders(userId: string | undefined): PushState | "none" | undefined {
  const [state, setState] = useState<PushState | "none">();
  useEffect(() => {
    let live = true;
    void Promise.all([pushKey(), pushState(userId)]).then(([key, s]) => {
      if (live) setState(key === null ? "none" : s);
    });
    return () => {
      live = false;
    };
  }, [userId]);
  return state;
}

/**
 * What is left to set up, in the order it pays off. Null once everything is done, or
 * while the answers are still loading, so the list never flashes steps that are done.
 */
function useSteps(): Step[] | null {
  const agent = useAgentSettings().data;
  const me = useMe().data;
  const reminders = useReminders(me?.id);
  const calendars = useQuery({ queryKey: qk.calendarAccounts, queryFn: api.calendarAccounts });
  const clients = useMcpAgents().data;
  if (!agent || reminders === undefined || !calendars.data || !clients) return null;

  const steps: Step[] = [
    {
      key: "key",
      label: agent.has_model_key === false ? "Add your AI key" : "Turn the agent on",
      hint: "So Slate can answer, take voice memos, and triage what you add",
      to: "/settings/agents",
      done: agent.has_model_key !== false && agent.enabled,
    },
    {
      key: "rules",
      label: "Write how you work",
      hint: "Where things go and what counts as urgent, in your own words",
      to: "/settings/rules",
      done: agent.instructions.trim() !== "",
    },
  ];
  if (reminders !== "none" && reminders !== "unsupported") {
    steps.push({
      key: "reminders",
      label:
        reminders === "needs_home_screen"
          ? "Add Slate to your Home Screen for reminders"
          : "Turn on reminders for this device",
      hint: "A notification when an item's time comes",
      to: "/settings/general",
      done: reminders === "on",
    });
  }
  if (calendars.data.available) {
    steps.push({
      key: "calendar",
      label: "Connect your calendar",
      hint: "Fastmail or any CalDAV calendar, shown beside your items",
      to: "/settings/calendars",
      done: calendars.data.accounts.length > 0,
    });
  }
  steps.push({
    key: "mcp",
    label: "Connect Claude or another MCP client",
    hint: "So other agents can read and add to Slate",
    to: "/settings/agents",
    done: clients.length > 0,
  });
  return steps;
}

/**
 * Home, until Slate is set up: the few things worth doing first, each a link to where
 * it is done, ticked off as they are. It goes away for good when all are done or on Hide.
 */
export function SetupSteps() {
  const steps = useSteps();
  const go = useGo();
  const hide = () => useDesk.getState().setSetupHidden(true);
  const allDone = steps?.every((s) => s.done) ?? false;
  useEffect(() => {
    if (allDone) useDesk.getState().setSetupHidden(true);
  }, [allDone]);
  if (!steps || allDone) return null;
  const left = steps.filter((s) => !s.done).length;
  return (
    <section aria-labelledby="setup-title" className="mt-5">
      <div className="flex items-center">
        <h2 id="setup-title" className="flex-1 text-meta font-medium text-ink3">
          Set up Slate · {left} to go
        </h2>
        <button type="button" className="btn-ghost btn-sm -mr-2" onClick={hide}>
          Hide
        </button>
      </div>
      <ul className="mt-1">
        {steps.map((s) => (
          <li key={s.key}>
            <button
              type="button"
              onClick={() => go(s.to)}
              className="-mx-2 flex min-h-[44px] w-[calc(100%+16px)] items-center gap-2.5 rounded-md px-2 text-left hover:bg-hover desk:min-h-[34px]"
            >
              <StatusIcon status={s.done ? "done" : "todo"} />
              <span
                className={`shrink-0 text-ui ${s.done ? "text-ink3 line-through" : "text-ink"}`}
              >
                {s.label}
              </span>
              {!s.done && (
                <span className="hidden min-w-0 flex-1 truncate text-meta text-ink3 min-[560px]:inline">
                  {s.hint}
                </span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
