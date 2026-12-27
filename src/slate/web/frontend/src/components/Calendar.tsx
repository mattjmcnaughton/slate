/**
 * The calendar. An open item with a due date, a due time, and a duration
 * is a block on the day; with a time but no duration it is a point (a deadline);
 * with a date but no time it waits in Anytime. Repeating items draw their later runs
 * as dashed ghosts. Plan places Anytime items into free time as marigold suggestions,
 * worked out in the browser from data already loaded: no AI call, no extra query.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type Task, api } from "../lib/api";
import {
  addDays,
  addMinutes,
  dayOfMonth,
  formatDuration,
  formatLong,
  formatTime,
  monthName,
  weekdayName,
} from "../lib/dates";
import { useGo, usePath } from "../lib/nav";
import { type Lookups, useAgenda, useLookups } from "../lib/queries";
import { useUI } from "../stores/ui";
import { PanelFrame } from "./Panels";
import { IconRepeat } from "./icons";

const HOUR = 52; // px per hour
const START = 7; // first hour drawn
const END = 24;
const DAY_START = 9 * 60; // Plan places work between 9 and 6
const DAY_END = 18 * 60;
const GUESS = 30; // minutes Plan assumes for an item with no duration

type Kind = "block" | "point" | "ghost" | "suggested";
interface Placed {
  key: string;
  task: Task;
  start: number; // minutes from midnight
  minutes: number;
  kind: Kind;
  guessed?: boolean;
  lane?: number;
  lanes?: number;
}

const isOpen = (t: Task) => t.status !== "done" && t.status !== "canceled";
const mins = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (m: number) => formatTime(addMinutes("00:00", m));

function colorOf(t: Task, l: Lookups): string {
  const p = t.project_id ? l.projects.get(t.project_id) : undefined;
  const a = p?.area_id ? l.areas.get(p.area_id) : t.area_id ? l.areas.get(t.area_id) : undefined;
  return p?.color ?? a?.color ?? "rgb(var(--ink3))";
}

/** Side-by-side lanes for blocks that overlap. */
function lay(items: Placed[]): Placed[] {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.minutes - a.minutes);
  const out: Placed[] = [];
  let group: Placed[] = [];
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
}

/** One day's timed items, ghosts, and the dated items with no time. */
function useDays(count: number): { today?: string; days: Day[]; overdue: Task[] } {
  const { data } = useAgenda(Math.max(count, 7));
  if (!data) return { days: [], overdue: [] };
  const byId = new Map<string, Task>();
  for (const d of data.days) for (const t of d.tasks) byId.set(t.id, t);
  for (const t of data.overdue) byId.set(t.id, t);
  const days = data.days.slice(0, count).map((d): Day => {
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
    const planned =
      timed.reduce((s, p) => s + (isOpen(p.task) ? p.minutes : 0), 0) +
      anytime.reduce((s, t) => s + (t.duration_minutes ?? 0), 0);
    return { date: d.date, timed, anytime, planned };
  });
  return { today: data.today, days, overdue: data.overdue.filter(isOpen) };
}

/** Plan: each Anytime item, longest first, into the first free gap between 9 and 6. */
function plan(day: Day, items: Task[], from: number): Placed[] {
  const busy = day.timed
    .filter((p) => p.minutes > 0 && isOpen(p.task))
    .map((p) => [p.start, p.start + p.minutes] as const);
  const out: Placed[] = [];
  const todo = [...items].sort(
    (a, b) => (b.duration_minutes ?? GUESS) - (a.duration_minutes ?? GUESS),
  );
  for (const t of todo) {
    const need = t.duration_minutes ?? GUESS;
    let at = Math.max(DAY_START, Math.ceil(from / 15) * 15);
    for (;;) {
      const clash = [...busy, ...out.map((p) => [p.start, p.start + p.minutes] as const)].find(
        ([s, e]) => at < e && s < at + need,
      );
      if (!clash) break;
      at = Math.ceil(clash[1] / 15) * 15;
    }
    if (at + need > DAY_END) continue;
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
  const top = ((p.start - START * 60) / 60) * HOUR;
  const done = !isOpen(p.task);
  const lanes = p.lanes ?? 1;
  const pos = {
    top,
    left: `calc(${((p.lane ?? 0) / lanes) * 100}% + 2px)`,
    width: `calc(${100 / lanes}% - 4px)`,
  };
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
            {p.task.recurrence && <IconRepeat size={10} />}
            {clock(p.start)}
            {tall && `–${clock(p.start + p.minutes)}`}
            {p.kind === "suggested" && p.guessed ? " · guessed 30m" : ""}
          </span>
        )}
      </span>
    </button>
  );
}

function Grid({ children, now }: { children: React.ReactNode; now?: number }) {
  const hours = Array.from({ length: END - START }, (_, i) => START + i);
  return (
    <div className="relative" style={{ height: (END - START) * HOUR }}>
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
  const { today, days, overdue } = useDays(7);
  const lookups = useLookups();
  const go = useGo();
  const now = useNowMinutes();
  const [selected, setSelected] = useState<string | null>(null);
  const date = selected ?? today;
  // After 6 there is no free time left today, so Plan works on tomorrow.
  const rollover = planning && date === today && now > DAY_END - 60;
  const shownDate = rollover && date ? addDays(date, 1) : date;
  const day = days.find((d) => d.date === shownDate);
  const isToday = shownDate === today;
  const late = date === today ? overdue : [];
  const leftover = rollover ? (days.find((d) => d.date === date)?.anytime ?? []) : [];
  const anytime = [...leftover, ...(day?.anytime ?? [])];
  // A later run of a repeating item is not an item of its own: moving it would move
  // the current run, so Plan leaves those alone.
  const movable = (t: Task) => t.due_date === shownDate || t.due_date === date || late.includes(t);
  const suggestions =
    planning && day ? plan(day, [...late, ...anytime].filter(movable), isToday ? now : 0) : [];
  const apply = useApplyPlan();
  const placed = new Set(suggestions.map((s) => s.task.id));
  const blocks = lay([...(day?.timed ?? []), ...suggestions]);
  const sub = day ? `${formatLong(day.date)} · ${formatDuration(day.planned)} planned` : undefined;
  const fits = `fits ${suggestions.length} anytime ${suggestions.length === 1 ? "item" : "items"} into free time between 9 and 6.`;
  const banner = !suggestions.length
    ? "Nothing left to place."
    : rollover
      ? `It's after 6, so Plan ${fits.replace("free time", "tomorrow's free time")}`
      : `Plan ${fits}`;

  return (
    <PanelFrame
      title="Calendar"
      sub={sub}
      actions={
        <div className="flex items-center gap-1.5">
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
      <AnytimeTray
        items={anytime.filter((t) => !placed.has(t.id))}
        overdue={late.filter((t) => !placed.has(t.id))}
      />
      <div className="flex pr-2 pt-2 desk:pr-4">
        <Gutter />
        <div className="relative min-w-0 flex-1">
          <Grid now={isToday ? now : undefined}>
            {blocks.map((p) => (
              <Block key={p.key} p={p} lookups={lookups} />
            ))}
          </Grid>
        </div>
      </div>
    </PanelFrame>
  );
}

function WeekView() {
  const { today, days } = useDays(7);
  const lookups = useLookups();
  const go = useGo();
  const now = useNowMinutes();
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
      {/* Phone: one row per day, with how full it is and its timed items. */}
      <div className="desk:hidden">
        {days.map((d) => {
          const load = d.planned / (8 * 60);
          const timed = [...d.timed].sort((a, b) => a.start - b.start);
          return (
            <button
              key={d.date}
              type="button"
              onClick={() => go("/calendar")}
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
                {timed.map((p) => (
                  <div
                    key={p.key}
                    className={`flex items-center gap-2 text-meta ${p.kind === "ghost" ? "italic text-ink3" : "text-ink2"}`}
                  >
                    <span className="w-14 shrink-0 tabular-nums text-ink3">{clock(p.start)}</span>
                    <span
                      className="h-2 w-2 shrink-0 rounded-sm"
                      style={{
                        background:
                          p.kind === "point" ? "rgb(var(--red))" : colorOf(p.task, lookups),
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">{p.task.title}</span>
                    <span className="shrink-0 tabular-nums text-ink3">
                      {p.minutes ? formatDuration(p.minutes) : "due"}
                    </span>
                  </div>
                ))}
                {d.anytime.length > 0 && (
                  <div className="pl-16 text-meta text-ink3">+ {d.anytime.length} anytime</div>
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
            </div>
          ))}
        </div>
        <div className="flex pr-4">
          <Gutter />
          {days.map((d) => (
            <div key={d.date} className="relative min-w-0 flex-1 border-l border-line/60">
              <Grid now={d.date === today ? now : undefined}>
                {lay(d.timed).map((p) => (
                  <Block key={p.key} p={p} lookups={lookups} compact />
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
  if (mode === "week") return <WeekView />;
  return <DayView planning={mode === "plan"} />;
}
