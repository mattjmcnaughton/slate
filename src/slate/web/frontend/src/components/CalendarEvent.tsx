import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { CalendarAccount, ExternalEvent } from "../lib/api";
import { api } from "../lib/api";
import { formatDuration } from "../lib/dates";
import { useCalendarAccounts } from "../lib/queries";
import { useUI } from "../stores/ui";

export type EventDraft = ExternalEvent | { date: string; start: string | null };

const LENGTHS = [15, 30, 45, 60, 90, 120, 180, 240];

function writable(accounts: CalendarAccount[]) {
  return accounts.flatMap((a) =>
    a.calendars.map((c) => ({ account: a, calendar: c, key: `${a.id} ${c.url}` })),
  );
}

/**
 * Change or delete an event on another calendar, or make one. Saving edits the
 * event on its own server; a repeating event is only shown, since its runs are
 * changed in its own app.
 */
export function EventSheet({ draft, onClose }: { draft: EventDraft; onClose: () => void }) {
  const qc = useQueryClient();
  const accounts = useCalendarAccounts().data?.accounts ?? [];
  const existing = "href" in draft ? draft : null;
  const choices = writable(accounts);
  const [title, setTitle] = useState(existing?.title ?? "");
  const [date, setDate] = useState(draft.date);
  const [allDay, setAllDay] = useState(existing?.all_day ?? false);
  const [start, setStart] = useState((draft.start ?? "09:00").slice(0, 5));
  const [minutes, setMinutes] = useState(existing && !existing.all_day ? existing.minutes : 60);
  const [target, setTarget] = useState(
    existing ? `${existing.account_id} ${existing.calendar_url}` : (choices[0]?.key ?? ""),
  );
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const locked = existing?.repeating ?? false;
  useEffect(() => titleRef.current?.focus(), []);

  const done = (message: string) => {
    qc.invalidateQueries({ queryKey: ["calendar-events"] });
    useUI.getState().toast({ message });
    onClose();
  };
  const fail = (e: unknown) => {
    setBusy(false);
    useUI.getState().toast({
      tone: "error",
      message: e instanceof Error ? e.message : "The calendar did not take the change",
    });
  };
  const save = () => {
    const pick = choices.find((c) => c.key === target);
    if (!pick || !title.trim()) return;
    setBusy(true);
    api
      .saveCalendarEvent({
        account_id: pick.account.id,
        calendar_url: pick.calendar.url,
        href: existing?.href ?? null,
        etag: existing?.etag ?? null,
        title: title.trim(),
        date,
        start: allDay ? null : start,
        minutes: allDay ? 24 * 60 : minutes,
      })
      .then(() => done(existing ? "Event saved" : `Added to ${pick.calendar.name}`), fail);
  };
  const remove = () => {
    if (!existing) return;
    setBusy(true);
    api
      .deleteCalendarEvent({
        account_id: existing.account_id,
        href: existing.href,
        etag: existing.etag,
      })
      .then(() => done("Event deleted"), fail);
  };

  const row = "flex min-h-[40px] items-center gap-3";
  const label = "w-20 shrink-0 text-meta text-ink3";
  return (
    <div className="fixed inset-0 z-[55] flex items-end justify-center bg-scrim desk:items-center desk:px-4">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <form
        aria-label={existing ? "Event" : "New event"}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
        className="popover anim-rise relative w-full max-w-[440px] rounded-b-none p-5 pb-[calc(20px+env(safe-area-inset-bottom))] desk:rounded-b-xl desk:pb-5"
      >
        <input
          ref={titleRef}
          aria-label="Title"
          value={title}
          disabled={locked}
          placeholder="Event title"
          onChange={(e) => setTitle(e.target.value)}
          className="w-full bg-transparent text-title font-semibold text-ink outline-none placeholder:text-ink3"
        />
        <div className="mt-3 space-y-0.5 border-y border-line py-2">
          <div className={row}>
            <span className={label}>Calendar</span>
            {existing ? (
              <span className="flex items-center gap-2 text-ui text-ink">
                <span
                  className="h-2.5 w-2.5 rounded-sm"
                  style={{ background: existing.color ?? "rgb(var(--ink3))" }}
                />
                {existing.calendar_name}
              </span>
            ) : (
              <select
                aria-label="Calendar"
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className="field h-10 min-w-0 flex-1 desk:h-8"
              >
                {choices.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.calendar.name} · {c.account.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          <div className={row}>
            <span className={label}>Day</span>
            <input
              type="date"
              aria-label="Day"
              value={date}
              disabled={locked}
              onChange={(e) => e.target.value && setDate(e.target.value)}
              className="field h-10 desk:h-8"
            />
            <label className="flex items-center gap-1.5 text-ui text-ink2">
              <input
                type="checkbox"
                checked={allDay}
                disabled={locked}
                onChange={(e) => setAllDay(e.target.checked)}
              />
              All day
            </label>
          </div>
          {!allDay && (
            <div className={row}>
              <span className={label}>Time</span>
              <input
                type="time"
                aria-label="Start"
                value={start}
                step={300}
                disabled={locked}
                onChange={(e) => e.target.value && setStart(e.target.value)}
                className="field h-10 desk:h-8"
              />
              <select
                aria-label="Length"
                value={minutes}
                disabled={locked}
                onChange={(e) => setMinutes(Number(e.target.value))}
                className="field h-10 desk:h-8"
              >
                {[...new Set([...LENGTHS, minutes])]
                  .sort((a, b) => a - b)
                  .map((m) => (
                    <option key={m} value={m}>
                      {formatDuration(m)}
                    </option>
                  ))}
              </select>
            </div>
          )}
        </div>
        {locked && (
          <p className="mt-3 text-meta text-ink3">
            A repeating event. Change it in {existing?.calendar_name || "its calendar"}'s own app.
          </p>
        )}
        <div className="mt-4 flex items-center gap-2">
          {existing && !locked && (
            <button
              type="button"
              disabled={busy}
              onClick={remove}
              className="h-9 rounded-md px-2.5 text-ui text-red hover:bg-hover desk:h-8"
            >
              Delete
            </button>
          )}
          <span className="flex-1" />
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-md border border-line2 px-3 text-ui text-ink2 hover:bg-hover desk:h-8"
          >
            {locked ? "Close" : "Cancel"}
          </button>
          {!locked && (
            <button
              type="submit"
              disabled={busy || !title.trim() || !target}
              className="h-9 rounded-md bg-ink px-3 text-ui font-medium text-panel disabled:opacity-40 desk:h-8"
            >
              Save
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
