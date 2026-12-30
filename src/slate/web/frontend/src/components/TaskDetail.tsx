import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useTaskActions } from "../lib/actions";
import { describeActivity } from "../lib/activity";
import type { Activity, Comment, Task } from "../lib/api";
import {
  addMinutes,
  deadlineTone,
  formatDeadline,
  formatDue,
  formatDuration,
  formatRelative,
  formatTime,
} from "../lib/dates";
import { keyLabels } from "../lib/keys";
import { useGo } from "../lib/nav";
import {
  useActivity,
  useCommentMutations,
  useComments,
  useLookups,
  usePatchTask,
  useTask,
  useTasks,
  useToday,
  useToggleComplete,
} from "../lib/queries";
import type { MenuKind } from "../stores/ui";
import { useUI } from "../stores/ui";
import { AssigneeAvatar, Avatar, WhoName, useActor, useAssigneeName } from "./People";
import { areaOf } from "./Menus";
import { QuickAdd } from "./QuickAdd";
import { TaskRow } from "./TaskRow";
import { Waiting } from "./Waiting";
import {
  Dot,
  IconAppointment,
  IconAssign,
  IconBack,
  IconCalendar,
  IconClose,
  IconDeadline,
  IconFlame,
  IconPeople,
  IconPin,
  IconRepeat,
  IconTrash,
  IconTriage,
  PriorityIcon,
  StatusIcon,
  priorityLabel,
  statusLabel,
} from "./icons";

const Markdown = lazy(() => import("react-markdown"));

function Md({ children }: { children: string }) {
  return (
    <Suspense fallback={<p className="whitespace-pre-wrap">{children}</p>}>
      <Markdown>{children}</Markdown>
    </Suspense>
  );
}

export function TaskDetail({
  id,
  phone,
  backTo,
}: {
  id: string;
  phone: boolean;
  /** Inside a side panel: fill the panel and offer a way back to this list. */
  backTo?: string;
}) {
  const { data: task, isError } = useTask(id);
  const close = () => useUI.getState().closeDetail();

  return (
    <aside
      aria-label="Task detail"
      className={
        phone
          ? "anim-sheet fixed inset-0 z-40 flex flex-col bg-panel"
          : backTo
            ? "anim-pane absolute inset-0 z-10 flex flex-col bg-panel"
            : "anim-pane flex h-full w-[min(520px,44vw)] shrink-0 flex-col border-l border-line bg-panel"
      }
    >
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-3 pt-[env(safe-area-inset-top)] desk:px-4">
        {phone && (
          <button type="button" aria-label="Back" onClick={close} className="-ml-1 p-1.5 text-ink2">
            <IconBack size={18} />
          </button>
        )}
        {backTo && !phone && (
          <button
            type="button"
            onClick={close}
            className="-ml-1.5 flex h-7 items-center gap-1 rounded-md pl-1 pr-2 text-ui text-ink2 hover:bg-hover hover:text-ink"
          >
            <IconBack size={15} />
            {backTo}
          </button>
        )}
        <span className="min-w-[44px] text-meta tabular-nums text-ink3">{task?.key}</span>
        {task?.parent_id && (
          <button
            type="button"
            className="text-meta text-ink3 hover:text-ink"
            onClick={() => useUI.getState().openDetail(task.parent_id as string)}
          >
            subtask of {task.parent_key}
          </button>
        )}
        <span className="flex-1" />
        {task && <DeleteButton task={task} />}
        {!phone && !backTo && (
          <button
            type="button"
            aria-label="Close detail"
            onClick={close}
            className="rounded p-1.5 text-ink3 hover:bg-hover hover:text-ink"
          >
            <IconClose size={15} />
          </button>
        )}
      </header>
      {isError && !task ? (
        <div className="p-6 text-ui text-ink3">This task no longer exists.</div>
      ) : !task ? (
        <DetailSkeleton />
      ) : (
        <div
          className={`scroll-thin flex-1 overflow-y-auto ${
            phone ? "pb-[calc(72px+env(safe-area-inset-bottom))]" : "pb-8"
          }`}
        >
          <DetailBody key={task.id} task={task} />
        </div>
      )}
    </aside>
  );
}

/** The detail's layout before its data lands, so the pane does not jump. */
function DetailSkeleton() {
  return (
    <div className="px-5 pt-4 desk:px-6" aria-busy="true" aria-label="Loading">
      <div className="flex items-center gap-3">
        <span className="skel h-[18px] w-[18px] rounded-full" />
        <span className="skel h-6 w-3/5" />
      </div>
      <div className="mt-4 space-y-0.5 border-y border-line py-2.5">
        {[72, 56, 120, 88, 64, 104].map((w) => (
          <div key={w} className="flex min-h-[32px] items-center gap-3">
            <span className="skel h-3 w-12" />
            <span className="skel ml-8 h-3" style={{ width: w }} />
          </div>
        ))}
      </div>
      <div className="mt-5 space-y-2.5">
        <span className="skel block h-3.5 w-4/5" />
        <span className="skel block h-3.5 w-3/5" />
      </div>
    </div>
  );
}

function DeleteButton({ task }: { task: Task }) {
  const actions = useTaskActions();
  return (
    <button
      type="button"
      aria-label="Delete task"
      title="Delete"
      onClick={() => actions.remove([task.id])}
      className="rounded p-1.5 text-ink3 hover:bg-hover hover:text-red"
    >
      <IconTrash size={15} />
    </button>
  );
}

function DetailBody({ task }: { task: Task }) {
  const toggle = useToggleComplete();
  return (
    <div className="px-5 pt-4 desk:px-6">
      {task.needs_triage && (
        <div className="mb-3 flex items-center gap-2.5 rounded-md border border-line bg-hover/60 px-3 py-2">
          <IconTriage size={14} className="text-ink3" />
          <span className="min-w-0 flex-1 text-ui text-ink2">
            Needs triage. Make it a clear task, then mark it triaged.
          </span>
          <TriagedButton task={task} />
        </div>
      )}
      <div className="flex items-start gap-3">
        <button
          type="button"
          className="mt-[7px]"
          aria-label={task.status === "done" ? "Reopen" : "Complete"}
          onClick={() => toggle(task.id)}
        >
          <StatusIcon status={task.status} size={18} />
        </button>
        <Title task={task} />
      </div>
      <Properties task={task} />
      <Description task={task} />
      {!task.parent_id && <Subtasks task={task} />}
      <Timeline task={task} />
    </div>
  );
}

function Title({ task }: { task: Task }) {
  const patch = usePatchTask();
  const [value, setValue] = useState(task.title);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setValue(task.title), [task.title]);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
  });
  const save = () => {
    const v = value.trim();
    if (v && v !== task.title) patch.mutate({ id: task.id, patch: { title: v } });
    else setValue(task.title);
  };
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      aria-label="Title"
      onChange={(e) => setValue(e.target.value.replace(/\n/g, ""))}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          setValue(task.title);
          requestAnimationFrame(() => ref.current?.blur());
        }
      }}
      className={`min-w-0 flex-1 resize-none overflow-hidden rounded-md px-1 py-0.5 text-heading font-semibold leading-snug outline-none focus:bg-hover ${
        task.status === "done" ? "text-ink2" : "text-ink"
      }`}
    />
  );
}

function PropRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[32px] items-center gap-3">
      <span className="w-20 shrink-0 text-meta text-ink3">{label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

function PropButton({
  kind,
  task,
  label,
  children,
}: {
  kind: MenuKind;
  task: Task;
  /** Names a button that can be blank, and keeps it wide enough to click. */
  label?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        useUI
          .getState()
          .openMenu({ kind, taskIds: [task.id], anchor: { x: r.left, y: r.bottom + 4 } });
      }}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui text-ink hover:bg-hover ${label ? "min-w-24" : ""}`}
    >
      {children}
    </button>
  );
}

function Properties({ task }: { task: Task }) {
  const lookups = useLookups();
  const today = useToday();
  const patch = usePatchTask();
  const project = task.project_id ? lookups.projects.get(task.project_id) : undefined;
  const areaId = areaOf(task, lookups);
  const area = areaId ? lookups.areas.get(areaId) : undefined;
  const labels = task.label_ids.map((l) => lookups.labels.get(l)).filter((l) => l !== undefined);

  return (
    <div className="mt-4 space-y-0.5 border-y border-line py-2.5">
      <PropRow label="Status">
        <PropButton kind="status" task={task}>
          <StatusIcon status={task.status} />
          {statusLabel(task.status)}
        </PropButton>
      </PropRow>
      <PropRow label="Priority">
        <PropButton kind="priority" task={task}>
          <PriorityIcon priority={task.priority} />
          {task.priority ? priorityLabel(task.priority) : <span className="text-ink3">None</span>}
        </PropButton>
      </PropRow>
      <PropRow label="Assignee">
        <PropButton kind="assignee" task={task}>
          {task.assignee ? (
            <>
              <AssigneeAvatar assignee={task.assignee} />
              <span className={task.assignee.kind === "agent" ? "text-accent-ink" : undefined}>
                {task.assignee.name}
              </span>
            </>
          ) : (
            <>
              <IconAssign size={14} className="text-ink3" />
              <span className="text-ink3">Unassigned</span>
            </>
          )}
        </PropButton>
      </PropRow>
      {/* Area is where the item lives: its project's area, else the one it sits in. A
          blank row means none; the item waits in Triage. */}
      <PropRow label="Area">
        <PropButton kind="area" task={task} label={area ? `Area: ${area.name}` : "Area"}>
          {area && (
            <>
              <Dot color={area.color} size={7} />
              {area.name}
            </>
          )}
        </PropButton>
      </PropRow>
      <PropRow label="Project">
        <PropButton
          kind="areaProject"
          task={task}
          label={project ? `Project: ${project.name}` : "Project"}
        >
          {project && (
            <>
              <Dot color={project.color ?? area?.color ?? "rgb(var(--ink3))"} size={7} />
              {project.name}
            </>
          )}
        </PropButton>
      </PropRow>
      <PropRow label="Labels">
        <PropButton kind="labels" task={task}>
          {labels.length ? (
            labels.map((l) => (
              <span key={l.id} className="chip">
                <Dot color={l.color} size={6} />
                {l.name}
              </span>
            ))
          ) : (
            <span className="text-ink3">Add labels</span>
          )}
        </PropButton>
      </PropRow>
      <PropRow label="Due">
        <PropButton kind="due" task={task}>
          <IconCalendar size={14} className="text-ink3" />
          {task.due_date && today ? (
            <>
              {formatDue(task.due_date, today)}
              {task.due_time && <span className="text-ink2">{formatTime(task.due_time)}</span>}
            </>
          ) : (
            <span className="text-ink3">No date</span>
          )}
        </PropButton>
      </PropRow>
      <PropRow label="Deadline">
        <DeadlineField
          value={task.deadline ?? null}
          open={task.status !== "done" && task.status !== "canceled"}
          today={today}
          title="The last day this can be done. The due date is the day you plan to work on it."
          onSave={(deadline) => patch.mutate({ id: task.id, patch: { deadline } })}
        />
      </PropRow>
      <PropRow label="Duration">
        <select
          aria-label="Duration"
          value={task.duration_minutes ?? ""}
          onChange={(e) =>
            patch.mutate({
              id: task.id,
              patch: { duration_minutes: e.target.value ? Number(e.target.value) : null },
            })
          }
          className={`-ml-1.5 h-11 rounded-md bg-transparent px-1.5 text-ui outline-none hover:bg-hover desk:h-8 ${
            task.duration_minutes ? "text-ink" : "text-ink3"
          }`}
        >
          <option value="">None</option>
          {[5, 10, 15, 30, 45, 60, 90, 120, 180, 240].map((m) => (
            <option key={m} value={m}>
              {formatDuration(m)}
            </option>
          ))}
        </select>
        {task.duration_minutes && task.due_time && (
          <span className="text-meta text-ink3">
            until {formatTime(addMinutes(task.due_time, task.duration_minutes))}
          </span>
        )}
      </PropRow>
      <PropRow label="Repeat">
        <RepeatField
          task={task}
          onClear={() => patch.mutate({ id: task.id, patch: { clear_recurrence: true } })}
        />
      </PropRow>
      <PropRow label="Habit">
        <button
          type="button"
          role="switch"
          aria-checked={task.habit}
          title="A habit's missed days lapse instead of piling up as overdue, and done days build a streak"
          onClick={() => patch.mutate({ id: task.id, patch: { habit: !task.habit } })}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui hover:bg-hover"
        >
          <IconFlame size={14} className={task.habit ? "text-teal" : "text-ink3"} />
          {task.habit ? (
            <span className="text-ink">Habit{task.recurrence ? "" : ": give it a repeat"}</span>
          ) : (
            <span className="text-ink3">Not a habit</span>
          )}
        </button>
      </PropRow>
      <PropRow label="Appointment">
        <button
          type="button"
          role="switch"
          aria-checked={task.appointment}
          title="At a fixed time, somewhere, often with other people. Planning never moves it, and it shows on your calendar."
          onClick={() => patch.mutate({ id: task.id, patch: { appointment: !task.appointment } })}
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui hover:bg-hover"
        >
          <IconAppointment size={14} className={task.appointment ? "text-plum" : "text-ink3"} />
          {task.appointment ? (
            <span className="text-ink">Appointment{task.due_time ? "" : ": give it a time"}</span>
          ) : (
            <span className="text-ink3">Not an appointment</span>
          )}
        </button>
      </PropRow>
      {task.appointment && (
        <>
          <PropRow label="Place">
            <TextField
              label="Place"
              icon={<IconPin size={14} className="text-ink3" />}
              value={task.location}
              empty="Add a place"
              placeholder="Supercuts, 210 Main St"
              onSave={(location) => patch.mutate({ id: task.id, patch: { location } })}
            />
          </PropRow>
          <PropRow label="With">
            <TextField
              label="With"
              icon={<IconPeople size={14} className="text-ink3" />}
              value={task.people.join(", ")}
              empty="Add people"
              placeholder="Sam, Jo"
              shown={
                task.people.length
                  ? task.people.map((name) => (
                      <span key={name} className="chip">
                        {name}
                      </span>
                    ))
                  : undefined
              }
              onSave={(text) =>
                patch.mutate({
                  id: task.id,
                  patch: {
                    people: text
                      .split(",")
                      .map((n) => n.trim())
                      .filter(Boolean),
                  },
                })
              }
            />
          </PropRow>
        </>
      )}
    </div>
  );
}

/** A line of text shown as a button, edited in place: Enter or leaving saves, Escape drops. */
/** The last day an item or project can be done. Typing a year passes through years like
 *  0202, so a date is saved once it is a real one, and the box keeps what is typed until then.
 *  `open` shows the days left, which mean nothing once the work is closed. */
export function DeadlineField({
  value: deadline,
  open,
  today,
  title,
  onSave,
}: {
  value: string | null;
  open: boolean;
  today?: string;
  title: string;
  onSave: (deadline: string | null) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <label className="inline-flex h-11 items-center gap-1.5 rounded-md px-2 text-ui hover:bg-hover desk:h-7">
        <IconDeadline size={14} className="text-ink3" />
        <input
          type="date"
          aria-label="Deadline"
          title={title}
          value={draft ?? deadline ?? ""}
          onChange={(e) => {
            const day = e.target.value;
            setDraft(day);
            if (day !== (deadline ?? "") && (!day || day >= "2000-01-01")) onSave(day || null);
          }}
          onBlur={() => setDraft(null)}
          className={`bg-transparent outline-none ${deadline ? "text-ink" : "text-ink3"}`}
        />
      </label>
      {deadline && today && open && (
        <span className={`text-meta ${deadlineTone(deadline, today)}`}>
          {formatDeadline(deadline, today)}
        </span>
      )}
      {deadline && (
        <button
          type="button"
          aria-label="Remove the deadline"
          title="Remove the deadline"
          onClick={() => {
            setDraft(null);
            onSave(null);
          }}
          className="rounded-md p-1.5 text-ink3 hover:bg-hover hover:text-ink"
        >
          <IconClose size={12} />
        </button>
      )}
    </>
  );
}

function TextField({
  label,
  icon,
  value,
  empty,
  placeholder,
  shown,
  onSave,
}: {
  label: string;
  icon: React.ReactNode;
  value: string;
  empty: string;
  placeholder: string;
  shown?: React.ReactNode;
  onSave: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft !== null && draft.trim() !== value) onSave(draft.trim());
    setDraft(null);
  };
  if (draft !== null) {
    return (
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type
        autoFocus
        aria-label={label}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={placeholder}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          else if (e.key === "Escape") {
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className="h-7 w-full rounded-md bg-hover px-2 text-ui outline-none"
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={`Edit ${label.toLowerCase()}`}
      onClick={() => setDraft(value)}
      className="inline-flex min-h-7 max-w-full flex-wrap items-center gap-1.5 rounded-md px-2 text-left text-ui hover:bg-hover"
    >
      {icon}
      {shown ??
        (value ? (
          <span className="text-ink">{value}</span>
        ) : (
          <span className="text-ink3">{empty}</span>
        ))}
    </button>
  );
}

/** "12 days in a row" for a daily habit, "12 in a row" for other rhythms. */
export function streakText(task: Pick<Task, "streak" | "recurrence">): string | null {
  const s = task.streak;
  if (!s) return null;
  const daily = /^FREQ=DAILY(;INTERVAL=1)?$/.test(task.recurrence?.rrule ?? "");
  const unit = daily ? (s.current === 1 ? " day" : " days") : "";
  const now = s.current ? `${s.current}${unit} in a row` : "No streak yet";
  return s.best > s.current ? `${now} · best ${s.best}` : now;
}

function RepeatField({ task, onClear }: { task: Task; onClear: () => void }) {
  const patch = usePatchTask();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  if (task.parent_id) return <span className="px-2 text-ui text-ink3">Subtasks cannot repeat</span>;
  if (editing) {
    return (
      <input
        // biome-ignore lint/a11y/noAutofocus: opened by a click to type
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="every mon, every! 3 days"
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && value.trim()) {
            // The rule's text leaves out its start date, so sending it back unchanged
            // would re-anchor the series to today ("every 6 months" from May to Jan).
            if (value.trim() !== task.recurrence?.text) {
              patch.mutate({ id: task.id, patch: { due_string: value.trim() } });
            }
            setEditing(false);
          } else if (e.key === "Escape") {
            e.stopPropagation();
            setEditing(false);
          }
        }}
        className="h-7 w-full rounded-md bg-hover px-2 text-ui outline-none"
      />
    );
  }
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setValue(task.recurrence?.text ?? "");
          setEditing(true);
        }}
        className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui hover:bg-hover"
      >
        <IconRepeat size={14} className="text-ink3" />
        {task.recurrence ? (
          <>
            {task.recurrence.text}
            {task.recurrence.mode === "after_completion" && (
              <span className="text-ink3">after done</span>
            )}
          </>
        ) : (
          <span className="text-ink3">Does not repeat</span>
        )}
      </button>
      {task.recurrence && (
        <>
          <span className="text-meta tabular-nums text-ink3">
            {streakText(task) ?? `${task.completed_runs} done`}
          </span>
          <button
            type="button"
            onClick={onClear}
            className="ml-auto text-meta text-ink3 hover:text-red"
          >
            Stop repeating
          </button>
        </>
      )}
    </>
  );
}

function Description({ task }: { task: Task }) {
  const patch = usePatchTask();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(task.description);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editing) setValue(task.description);
  }, [task.description, editing]);
  useEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.max(96, el.scrollHeight)}px`;
    }
  });
  const save = () => {
    setEditing(false);
    if (value !== task.description) patch.mutate({ id: task.id, patch: { description: value } });
  };

  return (
    <section className="mt-4">
      {editing ? (
        <>
          <textarea
            ref={ref}
            // biome-ignore lint/a11y/noAutofocus: opened by a click to type
            autoFocus
            value={value}
            aria-label="Description"
            onChange={(e) => setValue(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
            placeholder="Add notes in Markdown"
            className="w-full resize-none rounded-md border border-line2 bg-bg/50 p-2.5 font-mono text-meta leading-relaxed outline-none"
          />
          <p className="mt-1 text-meta text-ink3">
            Markdown. Esc or {keyLabels("mod+enter").join(" ")} to save.
          </p>
        </>
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="block w-full rounded-md px-1 py-1 text-left text-ui hover:bg-hover/60"
        >
          {task.description.trim() ? (
            <div className="md">
              <Md>{task.description}</Md>
            </div>
          ) : (
            <span className="text-ink3">Add a description…</span>
          )}
        </button>
      )}
    </section>
  );
}

function Subtasks({ task }: { task: Task }) {
  const lookups = useLookups();
  const today = useToday();
  const { data: subs } = useTasks({ parent_id: task.id, include_closed: true, sort: "created" });
  const [adding, setAdding] = useState(false);
  return (
    <section className="mt-6">
      <div className="mb-1 flex items-center gap-2">
        <h3 className="text-ui font-semibold">Subtasks</h3>
        {task.subtask_count > 0 && (
          <span className="text-meta tabular-nums text-ink3">
            {task.subtask_count - task.open_subtask_count}/{task.subtask_count}
          </span>
        )}
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="text-meta text-ink3 hover:text-ink"
        >
          Add subtask
        </button>
      </div>
      <div className="overflow-hidden rounded-md border border-line [&>div:last-child>div]:border-b-0">
        {subs?.map((s) => (
          <TaskRow key={s.id} task={s} today={today} lookups={lookups} hideWhere />
        ))}
        <Waiting parentId={task.id} />
        {(adding || !subs?.length) && (
          <div className="bg-panel px-1 py-0.5">
            <QuickAdd
              variant="subtask"
              autoFocus={adding}
              placeholder="Add a subtask"
              defaults={{ parentId: task.id, projectId: task.project_id, areaId: task.area_id }}
            />
          </div>
        )}
      </div>
    </section>
  );
}

type Entry = { at: string; comment?: Comment; activity?: Activity };

/** "Moved to Done" as "Claude Code moved to Done", with who in front. */
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

function Timeline({ task }: { task: Task }) {
  const lookups = useLookups();
  const actor = useActor();
  const assigneeName = useAssigneeName();
  const comments = useComments(task.id).data ?? [];
  const activity = useActivity(task.id).data ?? [];
  const go = useGo();
  const { add } = useCommentMutations(task.id);
  const [draft, setDraft] = useState("");

  // "commented" entries are shown as the comment itself.
  const entries: Entry[] = [
    ...comments.map((c): Entry => ({ at: c.created_at, comment: c })),
    ...activity
      .filter((a) => a.kind !== "commented")
      .map((a): Entry => ({ at: a.created_at, activity: a })),
  ].sort(
    (a, b) =>
      Date.parse(a.at) - Date.parse(b.at) ||
      // Same instant: activity before comments, each in creation order.
      Number(Boolean(a.comment)) - Number(Boolean(b.comment)) ||
      // Ids are UUIDv7, so comparing them as strings is creation order.
      (a.activity?.id ?? a.comment?.id ?? "").localeCompare(b.activity?.id ?? b.comment?.id ?? ""),
  );

  const submit = () => {
    const body = draft.trim();
    if (!body) return;
    add.mutate(body, { onSuccess: () => setDraft("") });
  };

  return (
    <section className="mt-7">
      <div className="mb-2 flex items-baseline gap-3">
        <h3 className="flex-1 text-ui font-semibold">Activity</h3>
        <button
          type="button"
          className="text-meta text-ink3 underline decoration-ink3/40 hover:text-ink"
          title="Every change to this item from the audit log, with before and after and an Undo"
          onClick={() => go(`/settings/activity/${task.id}`)}
        >
          Full history
        </button>
      </div>
      <ol className="relative ml-[7px] border-l border-line pl-5">
        {entries.map((e) =>
          e.comment ? (
            <CommentItem key={`c${e.comment.id}`} comment={e.comment} taskId={task.id} />
          ) : e.activity ? (
            <li key={`a${e.activity.id}`} className="relative py-1.5 text-meta text-ink2">
              <span className="absolute -left-[24.5px] top-[11px] h-2 w-2 rounded-full border border-line2 bg-panel" />
              {e.activity.kind === "missed_run" ? (
                // Slate lapses a missed run on its own; no one did it.
                describeActivity(e.activity, lookups, assigneeName)
              ) : (
                <>
                  <WhoName who={actor(e.activity)} />{" "}
                  {lower(describeActivity(e.activity, lookups, assigneeName))}
                </>
              )}
              <span
                className="ml-2 text-ink3"
                title={new Date(e.activity.created_at).toLocaleString()}
              >
                {formatRelative(e.activity.created_at)}
              </span>
            </li>
          ) : null,
        )}
      </ol>
      <div className="mt-3 rounded-md border border-line focus-within:border-line2">
        <textarea
          value={draft}
          rows={2}
          aria-label="Comment"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder="Leave a comment"
          className="block w-full resize-none bg-transparent px-3 py-2 text-ui outline-none"
        />
        <div className="flex items-center justify-end gap-2 px-2 pb-2">
          <span className="hidden text-meta text-ink3 desk:inline">
            {keyLabels("mod+enter").join(" ")}
          </span>
          <button
            type="button"
            onClick={submit}
            disabled={!draft.trim() || add.isPending}
            className="h-7 rounded-md bg-ink px-3 text-meta font-medium text-panel disabled:opacity-40"
          >
            Comment
          </button>
        </div>
      </div>
    </section>
  );
}

function CommentItem({ comment, taskId }: { comment: Comment; taskId: string }) {
  const { edit, remove } = useCommentMutations(taskId);
  const who = useActor()(comment);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(comment.body);
  const edited = comment.updated_at !== comment.created_at;
  return (
    <li className="group relative my-2 rounded-md border border-line bg-bg/40 px-3 py-2">
      <span className="absolute -left-[24.5px] top-[14px] h-2 w-2 rounded-full bg-ink2" />
      <div className="mb-1 flex items-center gap-2 text-meta text-ink3">
        <Avatar {...who} size={16} />
        <WhoName who={who} />
        <span title={new Date(comment.created_at).toLocaleString()}>
          {formatRelative(comment.created_at)}
        </span>
        {edited && <span>(edited)</span>}
        <span className="flex-1" />
        {!editing && (
          <span className="flex gap-2 opacity-100 desk:opacity-0 desk:group-hover:opacity-100">
            <button type="button" className="hover:text-ink" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button
              type="button"
              className="hover:text-red"
              onClick={() =>
                useUI.getState().setConfirm({
                  title: "Delete this comment?",
                  confirmLabel: "Delete",
                  onConfirm: () => remove.mutate(comment.id),
                })
              }
            >
              Delete
            </button>
          </span>
        )}
      </div>
      {editing ? (
        <div>
          <textarea
            // biome-ignore lint/a11y/noAutofocus: opened by Edit
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setEditing(false);
                setValue(comment.body);
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && value.trim()) {
                edit.mutate({ id: comment.id, body: value.trim() });
                setEditing(false);
              }
            }}
            rows={3}
            className="w-full resize-none rounded border border-line2 p-2 text-ui outline-none"
          />
          <div className="mt-1 flex justify-end gap-2 text-meta">
            <button type="button" className="text-ink3" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="font-medium text-ink"
              disabled={!value.trim()}
              onClick={() => {
                edit.mutate({ id: comment.id, body: value.trim() });
                setEditing(false);
              }}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <div className="md text-ui">
          <Md>{comment.body}</Md>
        </div>
      )}
    </li>
  );
}

/** Marks a capture as a real task: it leaves the Triage queue. */
export function TriagedButton({ task }: { task: Task }) {
  const patch = usePatchTask();
  return (
    <button
      type="button"
      className="btn btn-sm shrink-0"
      title="It is a real task now: take it out of Triage"
      onClick={(e) => {
        e.stopPropagation();
        patch.mutate(
          { id: task.id, patch: { needs_triage: false } },
          { onSuccess: () => useUI.getState().toast({ message: `Triaged ${task.key}` }) },
        );
      }}
    >
      Triaged
    </button>
  );
}
