/**
 * The calendar. An open item with a due date, a due time, and a duration
 * is a block on the day; with a time but no duration it is a point (a deadline);
 * with a date but no time it waits in Anytime. Repeating items draw their later runs
 * as dashed ghosts. Events from other calendars (Settings → Calendars) sit beside
 * them in their calendar's color and open an editor. Plan places Anytime items into
 * free time, around those events, as marigold suggestions, worked out in the browser
 * from data already loaded: no AI call, no extra query.
 */
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { type CalendarSync, type ExternalEvent, type Finished, type Task, api } from "../lib/api";
import {
  addDays,
  addMinutes,
  dayOfMonth,
  diffDays,
  formatDuration,
  formatLong,
  formatRelative,
  formatTime,
  monthName,
  weekday,
  weekdayName,
} from "../lib/dates";
import { isEditable } from "../lib/keys";
import { useGo, usePath } from "../lib/nav";
import {
  type Lookups,
  refreshAfterSync,
  syncCalendarNow,
  useAgenda,
  useAgendaRange,
  useCalendarAccounts,
  useCalendarEvents,
  useCalendarSync,
  useLookups,
  useSettings,
} from "../lib/queries";
import { useUI } from "../stores/ui";
import { type EventDraft, EventSheet } from "./CalendarEvent";
import { PanelFrame } from "./Panels";
import {
  IconAppointment,
  IconCheck,
  IconChevron,
  IconChevronLeft,
  IconRepeat,
  IconSync,
} from "./icons";

const HOUR = 52; // px per hour
const START = 7; // first hour drawn
const END = 24;
const GUESS = 30; // minutes Plan assumes for an item with no duration

/** A time the owner marked unavailable, on one day. */
interface Band {
  start: number; // minutes from midnight
  end: number;
  label: string;
}

type Kind = "block" | "point" | "ghost" | "suggested";
interface Placed {
  key: string;
  task: Task;
  start: number; // minutes from midnight
  minutes: number;
  kind: Kind;
  guessed?: boolean;
  /** A run finished this day, drawn faded where it was scheduled. */
  finished?: boolean;
  lane?: number;
  lanes?: number;
}

/** An event from another calendar, placed on a day. */
interface EventPlaced {
  key: string;
  event: ExternalEvent;
  start: number;
  minutes: number;
  lane?: number;
  lanes?: number;
}
type Laid = Placed | EventPlaced;

/** Opens the event editor; CalendarPanel owns it. */
const OpenEvent = createContext<(draft: EventDraft) => void>(() => {});

/**
 * Which week is shown. Weeks start on today, so the first week is the seven days
 * from today, as before; `focus` is the day the day view shows, and moving it past
 * the week moves the week.
 */
interface Nav {
  today?: string;
  focus?: string;
  start?: string;
  setFocus: (date: string | null) => void;
  /** Back (-1) or ahead (1) a day in the day view, a week in the week view. */
  shift: (n: number) => void;
  sync?: CalendarSync;
}
const NavContext = createContext<Nav>({ setFocus: () => {}, shift: () => {} });

const isOpen = (t: Task) => t.status !== "done" && t.status !== "canceled";
const mins = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (m: number) => formatTime(addMinutes("00:00", m));

/**
 * The owner's planning hours (9 to 6 until they are loaded) and, for a date, the times
 * they marked unavailable. Plan looks for free time inside the hours and outside those.
 */
function usePlanning() {
  const s = useSettings().data;
  return useMemo(() => {
    const blocks = s?.unavailable ?? [];
    return {
      // Nothing is drawn before the grid's first hour, so nothing is placed there.
      start: Math.max(START * 60, s ? mins(s.day_start) : 9 * 60),
      end: s ? mins(s.day_end) : 18 * 60,
      on: (date: string): Band[] =>
        blocks
          // The server counts days from Monday; weekday() counts from Sunday.
          .filter((u) => u.days.includes((weekday(date) + 6) % 7))
          // Skipped on this date: the time is free, and nothing is shaded.
          .filter((u) => !u.skip?.some((s) => s.start <= date && date <= s.end))
          .map((u) => ({ start: mins(u.start), end: mins(u.end), label: u.label })),
    };
  }, [s]);
}
type Hours = ReturnType<typeof usePlanning>;

function colorOf(t: Task, l: Lookups): string {
  const p = t.project_id ? l.projects.get(t.project_id) : undefined;
  const a = p?.area_id ? l.areas.get(p.area_id) : t.area_id ? l.areas.get(t.area_id) : undefined;
  return p?.color ?? a?.color ?? "rgb(var(--ink3))";
}

/** Side-by-side lanes for blocks that overlap. */
function lay<T extends Laid>(items: T[]): T[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.minutes - a.minutes);
  const out: T[] = [];
  let group: T[] = [];
  let groupEnd = -1;
  const flush = () => {
    const ends: number[] = [];
    for (const p of group) {
      let lane = ends.findIndex((e) => e <= p.start);
      if (lane < 0) lane = ends.length;
      ends[lane] = p.start + Math.max(p.minutes, 20);
      p.lane = lane;
    }
    for (const p of group) p.lanes = ends.length;
    out.push(...group);
    group = [];
  };
  for (const p of sorted) {
    if (p.start >= groupEnd) flush();
    group.push({ ...p });
    groupEnd = Math.max(groupEnd, p.start + Math.max(p.minutes, 20));
  }
  flush();
  return out;
}

interface Day {
  date: string;
  timed: Placed[];
  anytime: Task[];
  planned: number;
  /** Finished this day, by the day it was finished. */
  done: Finished[];
  /** Other calendars' events with a time, and their all-day ones. */
  events: EventPlaced[];
  allDay: ExternalEvent[];
}

interface Days {
  today?: string;
  days: Day[];
  overdue: Task[];
  /** Calendar accounts that could not be read. */
  errors: string[];
}

/** The week from `start`: timed items, ghosts, dated items with no time, and other calendars. */
function useDays(start: string | undefined): Days {
  const end = start ? addDays(start, 6) : undefined;
  const { data } = useAgendaRange(start, end);
  // A later week's ghosts belong to items due earlier, which this week's agenda lacks.
  const current = useAgenda().data;
  const external = useCalendarEvents(start, end).data;
  const accounts = useCalendarAccounts().data?.accounts ?? [];
  if (!data) return { days: [], overdue: [], errors: [] };
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const errors = (external?.errors ?? []).map(
    (e) => `${names.get(e.account_id) ?? "A calendar"}: ${e.message}`,
  );
  const byId = new Map<string, Task>();
  for (const a of [current, data]) {
    for (const d of a?.days ?? []) for (const t of d.tasks) byId.set(t.id, t);
    for (const t of a?.overdue ?? []) byId.set(t.id, t);
  }
  const days = data.days.map((d): Day => {
    const timed: Placed[] = [];
    const anytime: Task[] = [];
    for (const t of d.tasks) {
      if (t.due_time) {
        const n = t.duration_minutes ?? 0;
        timed.push({
          key: t.id,
          task: t,
          start: mins(t.due_time),
          minutes: n,
          kind: n ? "block" : "point",
        });
      } else if (isOpen(t)) anytime.push(t);
    }
    for (const g of d.ghosts) {
      const t = byId.get(g.task_id);
      const at = t?.recurrence?.time ?? t?.due_time;
      if (!t) continue;
      if (at) {
        timed.push({
          key: `${t.id}-${g.date}`,
          task: t,
          start: mins(at),
          minutes: t.duration_minutes ?? 0,
          kind: "ghost",
        });
      } else anytime.push(t);
    }
    // A finished block stays faded where it was scheduled, when that was this day.
    for (const f of d.done) {
      const t = f.task;
      if (f.due !== d.date || !t.due_time || !t.duration_minutes) continue;
      timed.push({
        key: `${t.id}-done-${d.date}`,
        task: t,
        start: mins(t.recurrence?.time ?? t.due_time),
        minutes: t.duration_minutes,
        kind: "block",
        finished: true,
      });
    }
    const planned =
      timed.reduce((s, p) => s + (isOpen(p.task) && !p.finished ? p.minutes : 0), 0) +
      anytime.reduce((s, t) => s + (t.duration_minutes ?? 0), 0);
    const mine = (external?.events ?? []).filter((e) => e.date === d.date);
    const events = mine
      .filter((e) => !e.all_day && e.start)
      .map((e) => ({
        key: `${e.href}-${e.date}-${e.start}`,
        event: e,
        start: mins(e.start as string),
        minutes: e.minutes,
      }));
    return {
      date: d.date,
      timed,
      anytime,
      planned,
      done: d.done ?? [],
      events,
      allDay: mine.filter((e) => e.all_day),
    };
  });
  return { today: data.today, days, overdue: data.overdue.filter(isOpen), errors };
}

/** Back, the week shown, ahead, Today, and the Slate calendar's sync. */
function RangeBar({ week }: { week: boolean }) {
  const { today, focus, start, shift, setFocus, sync } = useContext(NavContext);
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (!today || !focus || !start) return null;
  const end = addDays(start, 6);
  const unit = week ? "week" : "day";
  const away = week ? start !== today : focus !== today;
  const label =
    monthName(start, true) === monthName(end, true)
      ? `${monthName(start, true)} ${dayOfMonth(start)} – ${dayOfMonth(end)}`
      : `${monthName(start, true)} ${dayOfMonth(start)} – ${monthName(end, true)} ${dayOfMonth(end)}`;
  const syncNow = () => {
    setBusy(true);
    syncCalendarNow(qc)
      .catch((e: unknown) =>
        useUI.getState().toast({
          tone: "error",
          message: e instanceof Error ? e.message : "The calendar did not answer",
        }),
      )
      .finally(() => setBusy(false));
  };
  const arrow =
    "flex h-8 w-8 items-center justify-center rounded-md text-ink2 hover:bg-hover desk:h-7 desk:w-7";
  return (
    <div className="flex items-center gap-1 border-b border-line px-2 py-1 desk:px-3">
      <button
        type="button"
        onClick={() => shift(-1)}
        aria-label={`Previous ${unit}`}
        title={`Previous ${unit} ([)`}
        className={arrow}
      >
        <IconChevronLeft size={14} />
      </button>
      <span className="min-w-0 truncate text-ui font-medium tabular-nums text-ink">{label}</span>
      <button
        type="button"
        onClick={() => shift(1)}
        aria-label={`Next ${unit}`}
        title={`Next ${unit} (])`}
        className={arrow}
      >
        <IconChevron size={14} />
      </button>
      {away && (
        <button
          type="button"
          onClick={() => setFocus(null)}
          title="Back to today (t)"
          className="ml-1 h-7 rounded-md border border-line2 px-2.5 text-meta font-medium text-ink2 hover:bg-hover"
        >
          Today
        </button>
      )}
      <span className="flex-1" />
      {sync?.syncing && (
        <button
          type="button"
          onClick={syncNow}
          disabled={busy}
          title="Sync with the Slate calendar now"
          className="flex h-7 items-center gap-1.5 rounded-md px-2 text-meta text-ink3 hover:bg-hover hover:text-ink2"
        >
          <IconSync size={13} className={busy ? "animate-spin" : ""} />
          <span>
            {busy
              ? "Syncing"
              : sync.last_synced
                ? `Synced ${formatRelative(sync.last_synced)}`
                : "Sync now"}
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * Plan: each Anytime item, longest first, into the first free gap in the owner's planning
 * hours, around what is on the calendar and the times marked unavailable.
 */
function plan(day: Day, items: Task[], from: number, hours: Hours): Placed[] {
  const busy = [
    ...[...day.timed.filter((p) => p.minutes > 0 && isOpen(p.task)), ...day.events].map(
      (p) => [p.start, p.start + p.minutes] as const,
    ),
    ...hours.on(day.date).map((b) => [b.start, b.end] as const),
  ];
  const out: Placed[] = [];
  const todo = [...items].sort(
    (a, b) => (b.duration_minutes ?? GUESS) - (a.duration_minutes ?? GUESS),
  );
  for (const t of todo) {
    const need = t.duration_minutes ?? GUESS;
    let at = Math.max(hours.start, Math.ceil(from / 15) * 15);
    for (;;) {
      const clash = [...busy, ...out.map((p) => [p.start, p.start + p.minutes] as const)].find(
        ([s, e]) => at < e && s < at + need,
      );
      if (!clash) break;
      at = Math.ceil(clash[1] / 15) * 15;
    }
    if (at + need > hours.end) continue;
    out.push({
      key: `plan-${t.id}`,
      task: t,
      start: at,
      minutes: need,
      kind: "suggested",
      guessed: t.duration_minutes == null,
    });
  }
  return out;
}

function Block({ p, lookups, compact }: { p: Placed; lookups: Lookups; compact?: boolean }) {
  const done = p.finished || !isOpen(p.task);
  const pos = position(p);
  const open = () => useUI.getState().openDetail(p.task.id);
  if (p.kind === "point") {
    return (
      <button
        type="button"
        onClick={open}
        title="Has a time but no duration: a deadline, not a block"
        className="absolute z-10 flex h-[20px] -translate-y-1/2 items-center gap-1.5 text-left"
        style={pos}
      >
        <span className="h-2 w-2 shrink-0 rounded-full border-2 border-red bg-panel" />
        <span className="h-px flex-1 bg-red/60" />
        <span className="truncate rounded bg-panel px-1.5 text-meta font-medium text-red">
          {compact ? "" : `${clock(p.start)} `}
          {p.task.title}
        </span>
      </button>
    );
  }
  const h = Math.max((p.minutes / 60) * HOUR, 22) - 2;
  const tall = h >= 40;
  const tone =
    p.kind === "suggested"
      ? "border border-dashed border-accent bg-accent-soft text-accent-ink"
      : p.kind === "ghost"
        ? "border border-dashed border-line2 bg-panel/60 text-ink2"
        : "border border-line bg-raise text-ink shadow-[0_1px_1px_rgb(0_0_0/0.04)]";
  return (
    <button
      type="button"
      onClick={open}
      className={`absolute overflow-hidden rounded-md text-left ${tone} ${done ? "opacity-55" : ""}`}
      style={{ ...pos, height: h }}
    >
      {p.kind !== "suggested" && (
        <span
          className="absolute inset-y-0 left-0 w-[3px]"
          style={{ background: colorOf(p.task, lookups), opacity: p.kind === "ghost" ? 0.4 : 1 }}
        />
      )}
      <span
        className={`flex h-full pl-2.5 pr-1.5 ${tall ? "flex-col pt-1" : "items-center gap-1.5"}`}
      >
        <span
          className={`truncate font-medium ${compact ? "text-micro" : "text-meta"} ${done ? "line-through" : ""} ${p.kind === "ghost" ? "italic" : ""}`}
        >
          {p.task.title}
        </span>
        {!compact && (
          <span className="flex shrink-0 items-center gap-1 text-micro tabular-nums opacity-80">
            {p.task.appointment && <IconAppointment size={10} className="shrink-0 text-plum" />}
            {p.task.recurrence && <IconRepeat size={10} />}
            {clock(p.start)}
            {tall && `–${clock(p.start + p.minutes)}`}
            {p.kind === "suggested" && p.guessed ? " · guessed 30m" : ""}
          </span>
        )}
        {!compact && p.task.location && (
          <span className="truncate text-micro opacity-80">{p.task.location}</span>
        )}
      </span>
    </button>
  );
}

function position(p: Laid) {
  const lanes = p.lanes ?? 1;
  return {
    top: ((p.start - START * 60) / 60) * HOUR,
    left: `calc(${((p.lane ?? 0) / lanes) * 100}% + 2px)`,
    width: `calc(${100 / lanes}% - 4px)`,
  };
}

/** Another calendar's event: tinted in its calendar's color, opens the event editor. */
function EventBlock({ p, compact }: { p: EventPlaced; compact?: boolean }) {
  const open = useContext(OpenEvent);
  const color = p.event.color ?? "#64748b";
  const h = Math.max((p.minutes / 60) * HOUR, 22) - 2;
  const tall = h >= 40;
  return (
    <button
      type="button"
      onClick={() => open(p.event)}
      title={`${p.event.title} · ${p.event.calendar_name}`}
      className="absolute overflow-hidden rounded-md border text-left text-ink"
      style={{ ...position(p), height: h, background: `${color}26`, borderColor: `${color}59` }}
    >
      <span className="absolute inset-y-0 left-0 w-[3px]" style={{ background: color }} />
      <span
        className={`flex h-full pl-2.5 pr-1.5 ${tall ? "flex-col pt-1" : "items-center gap-1.5"}`}
      >
        <span className={`truncate font-medium ${compact ? "text-micro" : "text-meta"}`}>
          {p.event.title || "(no title)"}
        </span>
        {!compact && (
          <span className="flex shrink-0 items-center gap-1 text-micro tabular-nums text-ink2">
            {p.event.repeating && <IconRepeat size={10} />}
            {clock(p.start)}
            {tall && `–${clock(p.start + p.minutes)}`}
            {tall && ` · ${p.event.calendar_name}`}
          </span>
        )}
      </span>
    </button>
  );
}

function Laid({ p, lookups, compact }: { p: Laid; lookups: Lookups; compact?: boolean }) {
  return "event" in p ? (
    <EventBlock p={p} compact={compact} />
  ) : (
    <Block p={p} lookups={lookups} compact={compact} />
  );
}

/** All-day events from other calendars, above the hours. */
function AllDay({ events }: { events: ExternalEvent[] }) {
  const open = useContext(OpenEvent);
  if (!events.length) return null;
  return (
    <div className="flex flex-wrap gap-1 border-b border-line px-4 py-1.5 desk:px-5">
      {events.map((e) => (
        <button
          key={`${e.href}-${e.date}`}
          type="button"
          onClick={() => open(e)}
          className="flex h-7 max-w-full items-center gap-1.5 rounded px-2 text-meta font-medium text-ink"
          style={{ background: `${e.color ?? "#64748b"}26` }}
        >
          <span
            className="h-2 w-2 shrink-0 rounded-sm"
            style={{ background: e.color ?? "#64748b" }}
          />
          <span className="truncate">{e.title || "(no title)"}</span>
        </button>
      ))}
    </div>
  );
}

/** Calendars that could not be read, so a gap in the day isn't taken for free time. */
function CalendarErrors({ errors }: { errors: string[] }) {
  const go = useGo();
  if (!errors.length) return null;
  return (
    <button
      type="button"
      onClick={() => go("/settings/calendars")}
      className="block w-full border-b border-line bg-red/5 px-4 py-2 text-left text-meta text-red desk:px-5"
    >
      Couldn't read {errors.join("; ")}. Open Settings → Calendars.
    </button>
  );
}

function Grid({
  children,
  now,
  bands,
}: {
  children: React.ReactNode;
  now?: number;
  /** Times marked unavailable, shaded behind the day's blocks. */
  bands?: Band[];
}) {
  const hours = Array.from({ length: END - START }, (_, i) => START + i);
  return (
    <div className="relative" style={{ height: (END - START) * HOUR }}>
      {bands?.map((b) => {
        const top = Math.max(b.start, START * 60);
        return (
          <div
            key={`${b.start}-${b.end}-${b.label}`}
            title={`${b.label || "Unavailable"}, ${clock(b.start)} to ${clock(b.end)}`}
            className="absolute inset-x-0 overflow-hidden bg-hover/70"
            style={{ top: ((top - START * 60) / 60) * HOUR, height: ((b.end - top) / 60) * HOUR }}
          >
            <span className="absolute bottom-1 right-1.5 max-w-full truncate text-micro text-ink3">
              {b.label || "Unavailable"}
            </span>
          </div>
        );
      })}
      {hours.map((h) => (
        <div
          key={h}
          className="absolute inset-x-0 border-t border-line/80"
          style={{ top: (h - START) * HOUR }}
        />
      ))}
      {children}
      {now !== undefined && now >= START * 60 && (
        <div
          className="pointer-events-none absolute inset-x-0 z-20 flex items-center"
          style={{ top: ((now - START * 60) / 60) * HOUR }}
        >
          <span className="-ml-1 h-2 w-2 rounded-full bg-ink" />
          <span className="h-[1.5px] flex-1 bg-ink" />
        </div>
      )}
    </div>
  );
}

function Gutter() {
  return (
    <div className="relative w-11 shrink-0" style={{ height: (END - START) * HOUR }}>
      {Array.from({ length: END - START }, (_, i) => START + i).map((h) =>
        h === START ? null : (
          <span
            key={h}
            className="absolute right-2 -translate-y-1/2 text-micro tabular-nums text-ink3"
            style={{ top: (h - START) * HOUR }}
          >
            {h % 12 === 0 ? 12 : h % 12}
            {h < 12 ? "a" : "p"}
          </span>
        ),
      )}
    </div>
  );
}

const doneWhen = (f: Finished) => {
  const t = f.task;
  if (f.due && t.due_time) return clock(mins(t.recurrence?.time ?? t.due_time));
  return t.duration_minutes ? formatDuration(t.duration_minutes) : "";
};

/**
 * What got done on the day, above Anytime. On the phone it is one line until
 * tapped, so the day's grid stays in view; on the desk it is open.
 */
function DoneRow({ items }: { items: Finished[] }) {
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const total = items.reduce((s, f) => s + (f.task.duration_minutes ?? 0), 0);
  const summary = `${items.length} ${items.length === 1 ? "item" : "items"}${
    total > 0 ? ` · ${formatDuration(total)}` : ""
  }`;
  return (
    <section className="border-b border-line bg-done/[0.06] px-4 py-1.5 desk:px-5 desk:py-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="flex min-h-[32px] w-full items-center gap-2 text-left text-meta desk:pointer-events-none desk:min-h-0"
      >
        <IconCheck size={12} className="text-done" />
        <span className="font-semibold text-done">Done</span>
        <span className="min-w-0 flex-1 truncate text-ink3">{summary}</span>
        <span className="text-ink3 desk:hidden">
          <IconChevron size={12} className={open ? "rotate-90" : ""} />
        </span>
      </button>
      <div className={`${open ? "flex" : "hidden"} flex-col desk:mt-0.5 desk:flex`}>
        {items.map((f) => (
          <button
            key={`${f.task.id}-${f.completed_at}`}
            type="button"
            onClick={() => useUI.getState().openDetail(f.task.id)}
            className="flex min-h-[36px] items-center gap-2 text-left desk:min-h-[26px]"
          >
            <span className="flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-full bg-done text-panel">
              <IconCheck size={9} />
            </span>
            <span className="min-w-0 flex-1 truncate text-ui text-ink3 line-through">
              {f.task.title}
            </span>
            <span className="shrink-0 text-meta tabular-nums text-ink3">{doneWhen(f)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function AnytimeTray({ items, overdue }: { items: Task[]; overdue: Task[] }) {
  const all = [...overdue, ...items];
  if (!all.length) return null;
  const total = all.reduce((s, t) => s + (t.duration_minutes ?? 0), 0);
  const unknown = all.filter((t) => t.duration_minutes == null).length;
  return (
    <section className="border-b border-line bg-bg/60 px-4 py-2 desk:px-5">
      <div className="mb-1 flex items-baseline gap-2 text-meta">
        <span className="font-semibold text-ink2">Anytime</span>
        <span className="text-ink3">
          {all.length} {all.length === 1 ? "item" : "items"}
          {total > 0 && ` · ${formatDuration(total)}`}
          {unknown > 0 && ` · ${unknown} with no duration`}
        </span>
      </div>
      <div className="flex flex-col">
        {all.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => useUI.getState().openDetail(t.id)}
            className="flex min-h-[36px] items-center gap-2 text-left desk:min-h-[28px]"
          >
            <span className="h-[13px] w-[13px] shrink-0 rounded-full border border-ink3" />
            <span className="min-w-0 flex-1 truncate text-ui text-ink">{t.title}</span>
            {overdue.includes(t) && <span className="text-meta text-red">overdue</span>}
            <span
              className={`shrink-0 rounded px-1.5 text-meta tabular-nums ${
                t.duration_minutes ? "bg-hover text-ink2" : "text-ink3"
              }`}
            >
              {t.duration_minutes ? formatDuration(t.duration_minutes) : "no duration"}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function ModeToggle({ week }: { week: boolean }) {
  const go = useGo();
  const btn = (on: boolean, label: string, to: string) => (
    <button
      type="button"
      onClick={() => go(to)}
      className={`h-7 rounded px-2.5 text-meta font-medium ${on ? "bg-panel text-ink shadow-pop" : "text-ink2"}`}
    >
      {label}
    </button>
  );
  return (
    <div className="flex rounded-md bg-hover p-0.5">
      {btn(!week, "Day", "/calendar")}
      {btn(week, "Week", "/calendar/week")}
    </div>
  );
}

function WeekStrip({
  days,
  today,
  selected,
  onSelect,
}: {
  days: Day[];
  today: string;
  selected: string;
  onSelect: (d: string) => void;
}) {
  return (
    <div className="grid grid-cols-7 gap-0.5 border-b border-line px-2 py-1.5 desk:px-3">
      {days.map((d) => {
        const on = d.date === selected;
        const load = Math.min(1, d.planned / (8 * 60));
        return (
          <button
            key={d.date}
            type="button"
            onClick={() => onSelect(d.date)}
            className={`flex flex-col items-center gap-0.5 rounded-md py-1 ${on ? "bg-ink text-panel" : "text-ink2 hover:bg-hover"}`}
          >
            <span className="text-micro uppercase tracking-wide opacity-80">
              {weekdayName(d.date, true).slice(0, 2)}
            </span>
            <span
              className={`text-ui font-semibold tabular-nums ${d.date === today && !on ? "text-ink" : ""}`}
            >
              {dayOfMonth(d.date)}
            </span>
            <span
              className={`h-[3px] w-6 overflow-hidden rounded-full ${on ? "bg-panel/25" : "bg-line"}`}
            >
              <span
                className={`block h-full rounded-full ${on ? "bg-panel" : "bg-ink3"}`}
                style={{ width: `${load * 100}%` }}
              />
            </span>
          </button>
        );
      })}
    </div>
  );
}

function useNowMinutes(): number {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

/**
 * Apply: each suggestion becomes the item's due date and time, and a guessed
 * length becomes its duration. Undo puts back what each item had.
 */
function useApplyPlan() {
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["agenda"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
  };
  const fail = (e: unknown) =>
    useUI.getState().toast({
      tone: "error",
      message: e instanceof Error ? e.message : "Could not update the calendar",
    });
  return async (date: string, items: Placed[]) => {
    const before = items.map(({ task }) => ({
      id: task.id,
      patch: {
        due_date: task.due_date,
        due_time: task.due_time,
        duration_minutes: task.duration_minutes ?? null,
      },
    }));
    try {
      await Promise.all(
        items.map((p) =>
          api.patchTask(p.task.id, {
            due_date: date,
            due_time: `${addMinutes("00:00", p.start)}:00`,
            ...(p.guessed ? { duration_minutes: p.minutes } : {}),
          }),
        ),
      );
    } catch (e) {
      fail(e);
    }
    refresh();
    useUI.getState().toast({
      message: `Scheduled ${items.length} ${items.length === 1 ? "item" : "items"}`,
      action: {
        label: "Undo",
        run: () => {
          Promise.all(before.map((b) => api.patchTask(b.id, b.patch)))
            .catch(fail)
            .finally(refresh);
        },
      },
    });
  };
}

function DayView({ planning }: { planning: boolean }) {
  const nav = useContext(NavContext);
  const { today, days, overdue, errors } = useDays(nav.start);
  const lookups = useLookups();
  const go = useGo();
  const now = useNowMinutes();
  const openEvent = useContext(OpenEvent);
  const hasCalendars = Boolean(useCalendarAccounts().data?.accounts.length);
  const setSelected = nav.setFocus;
  const date = nav.focus ?? today;
  const hours = usePlanning();
  // In the last hour of the day there is no free time left, so Plan works on tomorrow.
  const rollover = planning && date === today && now > hours.end - 60;
  const shownDate = rollover && date ? addDays(date, 1) : date;
  const day = days.find((d) => d.date === shownDate);
  const isToday = shownDate === today;
  const late = date === today ? overdue : [];
  const leftover = rollover ? (days.find((d) => d.date === date)?.anytime ?? []) : [];
  const anytime = [...leftover, ...(day?.anytime ?? [])];
  // A later run of a repeating item is not an item of its own: moving it would move
  // the current run, so Plan leaves those alone. An appointment's time is fixed.
  const movable = (t: Task) =>
    !t.appointment && (t.due_date === shownDate || t.due_date === date || late.includes(t));
  const suggestions =
    planning && day
      ? plan(day, [...late, ...anytime].filter(movable), isToday ? now : 0, hours)
      : [];
  const apply = useApplyPlan();
  const placed = new Set(suggestions.map((s) => s.task.id));
  const blocks = lay<Laid>([...(day?.timed ?? []), ...(day?.events ?? []), ...suggestions]);
  const sub = day ? `${formatLong(day.date)} · ${formatDuration(day.planned)} planned` : undefined;
  const fits = `fits ${suggestions.length} anytime ${suggestions.length === 1 ? "item" : "items"} into free time between ${clock(hours.start)} and ${clock(hours.end)}.`;
  const banner = !suggestions.length
    ? "Nothing left to place."
    : rollover
      ? `It's after ${clock(hours.end - 60)}, so Plan ${fits.replace("free time", "tomorrow's free time")}`
      : `Plan ${fits}`;

  return (
    <PanelFrame
      title="Calendar"
      sub={sub}
      actions={
        <div className="flex items-center gap-1.5">
          {!planning && hasCalendars && day && (
            <button
              type="button"
              onClick={() => openEvent({ date: day.date, start: null })}
              title="New event on another calendar"
              className="h-7 rounded-md border border-line2 px-2.5 text-meta font-medium text-ink2 hover:bg-hover"
            >
              Event
            </button>
          )}
          {!planning && (
            <button
              type="button"
              onClick={() => go("/calendar/plan")}
              className="h-7 rounded-md border border-accent/60 px-2.5 text-meta font-medium text-accent-ink hover:bg-accent-soft"
            >
              Plan
            </button>
          )}
          <ModeToggle week={false} />
        </div>
      }
    >
      <RangeBar week={false} />
      {today && (
        <WeekStrip days={days} today={today} selected={shownDate ?? today} onSelect={setSelected} />
      )}
      {planning && (
        <div className="sticky top-0 z-30 flex items-center gap-2 border-b border-accent/40 bg-accent-soft px-4 py-2 backdrop-blur desk:px-5">
          <span className="min-w-0 flex-1 text-ui text-accent-ink">{banner}</span>
          <button
            type="button"
            onClick={() => go("/calendar")}
            className="h-8 rounded-md px-2.5 text-ui text-ink2 hover:bg-hover"
          >
            Dismiss
          </button>
          <button
            type="button"
            disabled={!suggestions.length || !day}
            onClick={() => {
              if (day) {
                void apply(day.date, suggestions);
                setSelected(day.date);
              }
              go("/calendar");
            }}
            className="h-8 rounded-md bg-ink px-3 text-ui font-medium text-panel disabled:opacity-40"
          >
            Apply
          </button>
        </div>
      )}
      <CalendarErrors errors={errors} />
      <AllDay events={day?.allDay ?? []} />
      {!planning && <DoneRow items={day?.done ?? []} />}
      <AnytimeTray
        items={anytime.filter((t) => !placed.has(t.id))}
        overdue={late.filter((t) => !placed.has(t.id))}
      />
      <div className="flex pr-2 pt-2 desk:pr-4">
        <Gutter />
        <div className="relative min-w-0 flex-1">
          <Grid now={isToday ? now : undefined} bands={day ? hours.on(day.date) : undefined}>
            {blocks.map((p) => (
              <Laid key={p.key} p={p} lookups={lookups} />
            ))}
          </Grid>
        </div>
      </div>
    </PanelFrame>
  );
}

function WeekView() {
  const nav = useContext(NavContext);
  const { today, days, errors } = useDays(nav.start);
  const lookups = useLookups();
  const go = useGo();
  const now = useNowMinutes();
  const hours = usePlanning();
  const total = days.reduce((s, d) => s + d.planned, 0);
  const first = days[0]?.date;
  const last = days[days.length - 1]?.date;
  return (
    <PanelFrame
      title="Calendar"
      sub={
        first && last
          ? `${monthName(first, true)} ${dayOfMonth(first)} to ${monthName(last, true)} ${dayOfMonth(last)} · ${formatDuration(total)} planned`
          : undefined
      }
      actions={<ModeToggle week />}
    >
      <RangeBar week />
      <CalendarErrors errors={errors} />
      {/* Phone: one row per day, with how full it is and its timed items. */}
      <div className="desk:hidden">
        {days.map((d) => {
          const load = d.planned / (8 * 60);
          const timed = [
            ...d.timed.map((p) => ({
              key: p.key,
              start: p.start,
              minutes: p.minutes,
              title: p.task.title,
              faint: p.kind === "ghost",
              struck: Boolean(p.finished) || !isOpen(p.task),
              color: p.kind === "point" ? "rgb(var(--red))" : colorOf(p.task, lookups),
            })),
            ...d.events.map((p) => ({
              key: p.key,
              start: p.start,
              minutes: p.minutes,
              title: p.event.title || "(no title)",
              faint: false,
              struck: false,
              color: p.event.color ?? "#64748b",
            })),
          ].sort((a, b) => a.start - b.start);
          return (
            <button
              key={d.date}
              type="button"
              onClick={() => {
                nav.setFocus(d.date);
                go("/calendar");
              }}
              className="block w-full border-b border-line px-4 py-2.5 text-left"
            >
              <div className="flex items-baseline gap-2">
                <span className="text-ui font-semibold text-ink">
                  {d.date === today ? "Today" : weekdayName(d.date)}
                </span>
                <span className="text-meta text-ink3">
                  {monthName(d.date, true)} {dayOfMonth(d.date)}
                </span>
                <span className="flex-1" />
                <span className={`text-meta tabular-nums ${load > 1 ? "text-red" : "text-ink2"}`}>
                  {formatDuration(d.planned)}
                </span>
              </div>
              <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-line">
                <div
                  className={`h-full rounded-full ${load > 1 ? "bg-red" : "bg-ink3"}`}
                  style={{ width: `${Math.min(1, load) * 100}%` }}
                />
              </div>
              <div className="mt-1.5 space-y-0.5">
                {d.allDay.map((e) => (
                  <div
                    key={`${e.href}-${e.date}`}
                    className="flex items-center gap-2 text-meta text-ink2"
                  >
                    <span className="w-14 shrink-0 text-ink3">all day</span>
                    <span
                      className="h-2 w-2 shrink-0 rounded-sm"
                      style={{ background: e.color ?? "#64748b" }}
                    />
                    <span className="min-w-0 flex-1 truncate">{e.title || "(no title)"}</span>
                  </div>
                ))}
                {timed.map((p) => (
                  <div
                    key={p.key}
                    className={`flex items-center gap-2 text-meta ${p.faint ? "italic text-ink3" : "text-ink2"}`}
                  >
                    <span className="w-14 shrink-0 tabular-nums text-ink3">{clock(p.start)}</span>
                    <span className="h-2 w-2 shrink-0 rounded-sm" style={{ background: p.color }} />
                    <span
                      className={`min-w-0 flex-1 truncate ${p.struck ? "text-ink3 line-through" : ""}`}
                    >
                      {p.title}
                    </span>
                    <span className="shrink-0 tabular-nums text-ink3">
                      {p.minutes ? formatDuration(p.minutes) : "due"}
                    </span>
                  </div>
                ))}
                {d.anytime.length > 0 && (
                  <div className="pl-16 text-meta text-ink3">+ {d.anytime.length} anytime</div>
                )}
                {d.done.length > 0 && (
                  <div className="flex items-center gap-1.5 pl-16 text-meta text-done">
                    <IconCheck size={10} />
                    <span className="min-w-0 flex-1 truncate">
                      {d.done.length} done: {d.done.map((f) => f.task.title).join(", ")}
                    </span>
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>
      {/* Desk: a column per day. */}
      <div className="hidden desk:block">
        <div className="sticky top-0 z-30 flex border-b border-line bg-panel pr-4">
          <div className="w-11 shrink-0" />
          {days.map((d) => (
            <div key={d.date} className="min-w-0 flex-1 border-l border-line/60 px-1.5 py-1.5">
              <div
                className={`text-micro uppercase tracking-wide ${d.date === today ? "text-ink" : "text-ink3"}`}
              >
                {weekdayName(d.date, true)}
              </div>
              <div className="flex items-baseline justify-between">
                <span
                  className={`text-title font-semibold tabular-nums ${d.date === today ? "text-ink" : "text-ink2"}`}
                >
                  {dayOfMonth(d.date)}
                </span>
                <span className="text-micro tabular-nums text-ink3">
                  {formatDuration(d.planned)}
                </span>
              </div>
              <div className="truncate text-micro text-ink3">
                {d.anytime.length ? `${d.anytime.length} anytime` : " "}
              </div>
              {d.done.length > 0 && (
                <div
                  className="flex items-center gap-1 truncate text-micro font-medium text-done"
                  title={d.done.map((f) => f.task.title).join(", ")}
                >
                  <IconCheck size={9} />
                  {d.done.length} done
                </div>
              )}
              {d.done
                .filter((f) => !d.timed.some((p) => p.finished && p.task.id === f.task.id))
                .map((f) => (
                  <div
                    key={`${f.task.id}-${f.completed_at}`}
                    className="truncate text-micro text-ink3 line-through"
                  >
                    {f.task.title}
                  </div>
                ))}
              {d.allDay.map((e) => (
                <div
                  key={`${e.href}-${e.date}`}
                  className="mt-0.5 truncate rounded px-1 text-micro font-medium text-ink"
                  style={{ background: `${e.color ?? "#64748b"}26` }}
                >
                  {e.title || "(no title)"}
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="flex pr-4">
          <Gutter />
          {days.map((d) => (
            <div key={d.date} className="relative min-w-0 flex-1 border-l border-line/60">
              <Grid now={d.date === today ? now : undefined} bands={hours.on(d.date)}>
                {lay<Laid>([...d.timed, ...d.events]).map((p) => (
                  <Laid key={p.key} p={p} lookups={lookups} compact />
                ))}
              </Grid>
            </div>
          ))}
        </div>
      </div>
    </PanelFrame>
  );
}

export function CalendarPanel() {
  const [, , mode] = usePath().split("/");
  const [draft, setDraft] = useState<EventDraft | null>(null);
  const qc = useQueryClient();
  const today = useAgenda().data?.today;
  const [picked, setFocus] = useState<string | null>(null);
  const focus = picked ?? today;
  const start =
    today && focus ? addDays(today, 7 * Math.floor(diffDays(focus, today) / 7)) : undefined;
  const step = mode === "week" ? 7 : 1;
  const shift = (n: number) => {
    if (focus) setFocus(addDays(focus, n * step));
  };
  const sync = useCalendarSync();
  // A check that synced changes: show the items and events it changed. Each sync
  // moves last_synced, so a new answer is a new object.
  const checked = sync.data;
  useEffect(() => {
    if (checked?.changed) refreshAfterSync(qc);
  }, [checked, qc]);

  const shiftRef = useRef(shift);
  shiftRef.current = shift;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || isEditable(e.target)) return;
      if (e.key === "[") shiftRef.current(-1);
      else if (e.key === "]") shiftRef.current(1);
      else if (e.key === "t") setFocus(null);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Swipe on the phone: left for ahead, right for back. Mostly-vertical drags scroll.
  const touch = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    touch.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    const from = touch.current;
    const t = e.changedTouches[0];
    touch.current = null;
    if (!from || !t) return;
    const dx = t.clientX - from.x;
    const dy = t.clientY - from.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy)) shift(dx < 0 ? 1 : -1);
  };

  return (
    <NavContext.Provider value={{ today, focus, start, setFocus, shift, sync: sync.data }}>
      <OpenEvent.Provider value={setDraft}>
        <div className="contents" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
          {mode === "week" ? <WeekView /> : <DayView planning={mode === "plan"} />}
        </div>
        {draft && <EventSheet draft={draft} onClose={() => setDraft(null)} />}
      </OpenEvent.Provider>
    </NavContext.Provider>
  );
}
