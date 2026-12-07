import { useState } from "react";
import ReactMarkdown from "react-markdown";
import { Board } from "../../components/Board";
import { TypeTile } from "../../components/ItemType";
import { QuickAdd } from "../../components/QuickAdd";
import { Empty, type Group, TaskGroups, usePageContext } from "../../components/TaskList";
import { ProgressBar } from "../../components/TaskMeta";
import { TaskRow } from "../../components/TaskRow";
import {
  Dot,
  IconBack,
  IconBoard,
  IconClose,
  IconList,
  IconMic,
  IconRepeat,
  STATUSES,
} from "../../components/icons";
import type { Ghost, Task } from "../../lib/api";
import {
  diffDays,
  formatLong,
  formatRelative,
  formatShort,
  monthName,
  weekdayName,
} from "../../lib/dates";
import { useAgenda, useLookups, useTasks, useToday } from "../../lib/queries";
import { useUI } from "../../stores/ui";
import { typeOfTask } from "../mockApi";
import { composer } from "./Composer";
import { NoteRow } from "./Conversation";
import { useTasksById } from "./Proposals";
import { useDesk } from "./desk";
import { useGo } from "./nav";

/**
 * A side panel: a fixed bar, then a list that scrolls. Next to the agent it is a column
 * with compact rows; with the agent hidden it is the whole app, with full rows.
 */
export function PanelFrame({
  title,
  sub,
  back,
  actions,
  wide,
  children,
}: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  /** A panel opened from another panel: where the back button goes. */
  back?: { label: string; to: string };
  actions?: React.ReactNode;
  /** Use the full width with the agent hidden (boards). */
  wide?: boolean;
  children: React.ReactNode;
}) {
  const go = useGo();
  const byHand = useDesk((s) => s.byHand);
  return (
    <>
      <header className="flex h-bar shrink-0 items-center gap-2.5 border-b border-line pl-5 pr-2.5">
        {back && (
          <button
            type="button"
            onClick={() => go(back.to)}
            className="-ml-2 flex h-7 items-center gap-1 rounded-md pl-1 pr-2 text-ui text-ink2 hover:bg-hover hover:text-ink"
          >
            <IconBack size={15} />
            {back.label}
          </button>
        )}
        <h1 className="shrink-0 text-title font-semibold tracking-[-0.01em] text-ink">{title}</h1>
        {sub && <span className="min-w-0 truncate text-ui text-ink3">{sub}</span>}
        <span className="flex-1" />
        {actions}
        {!byHand && (
          <button
            type="button"
            aria-label="Close panel"
            title="Close (Esc)"
            onClick={() => go("/")}
            className="icon-btn"
          >
            <IconClose size={15} />
          </button>
        )}
      </header>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        <div className={byHand && !wide ? "mx-auto max-w-[920px]" : ""}>{children}</div>
      </div>
    </>
  );
}

const SKELETON = [168, 232, 124, 204, 148, 188, 220];

/** Rows the size of real rows, so the list does not move when the data lands. */
export function RowsSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="mt-2">
      <div className="flex h-[30px] items-center border-b border-line px-5">
        <span className="skel h-3 w-16" />
      </div>
      {SKELETON.map((w) => (
        <div key={w} className="flex h-row items-center gap-2.5 border-b border-line/70 px-5">
          <span className="skel h-3.5 w-3.5 rounded-full" />
          <span className="skel h-3" style={{ width: w }} />
          <span className="flex-1" />
          <span className="skel h-3 w-12" />
        </div>
      ))}
    </div>
  );
}

function AddLine({ placeholder }: { placeholder?: string }) {
  return (
    <div className="px-3 pt-2">
      <QuickAdd variant="inline" placeholder={placeholder} />
    </div>
  );
}

function useCompact() {
  return !useDesk((s) => s.byHand);
}

export function TodayPanel() {
  const { data } = useAgenda();
  const compact = useCompact();
  usePageContext({ dueToday: true }, []);
  const todayTasks = data?.days.find((d) => d.date === data.today)?.tasks ?? [];
  const open = todayTasks.filter((t) => t.status !== "done" && t.status !== "canceled");
  const done = todayTasks.filter((t) => t.status === "done");
  return (
    <PanelFrame title="Today" sub={data ? formatLong(data.today) : undefined}>
      <AddLine />
      {data ? (
        <TaskGroups
          compact={compact}
          typeOf={typeOfTask}
          groups={[
            { key: "overdue", title: "Overdue", tasks: data.overdue, tone: "red" },
            { key: "today", title: "To do", tasks: open, hideDue: true },
            { key: "done", title: "Done today", tasks: done, hideDue: true },
          ]}
          empty={<Empty title="All clear for today" body="Press C to add something." />}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

function GhostRow({ ghost, task }: { ghost: Ghost; task: Task | undefined }) {
  return (
    <button
      type="button"
      onClick={() => useUI.getState().openDetail(ghost.task_id)}
      title="A later run of a repeating item. Opens the item."
      className="flex min-h-[44px] w-full items-center gap-2 border-b border-dashed border-line px-4 text-left opacity-60 hover:opacity-90 desk:min-h-[36px] desk:px-5"
    >
      <span className="h-[14px] w-[14px] shrink-0 rounded-full border border-dashed border-ink3" />
      <span className="min-w-0 flex-1 truncate text-body italic text-ink2 desk:text-ui">
        {task?.title ?? "Repeating item"}
      </span>
      <span className="inline-flex items-center gap-1 text-meta text-ink3">
        <IconRepeat size={12} />
        {task?.recurrence?.text ?? "repeats"}
      </span>
    </button>
  );
}

function dayTitle(date: string, today: string) {
  const delta = diffDays(date, today);
  return (
    <>
      {delta === 0 ? "Today" : delta === 1 ? "Tomorrow" : weekdayName(date)}
      <span className="font-normal text-ink3">
        {monthName(date, true)} {Number(date.slice(8))}
      </span>
    </>
  );
}

export function UpcomingPanel() {
  const { data } = useAgenda(21);
  const compact = useCompact();
  usePageContext({}, []);
  const byId = new Map<string, Task>();
  for (const t of data?.overdue ?? []) byId.set(t.id, t);
  for (const d of data?.days ?? []) for (const t of d.tasks) byId.set(t.id, t);
  const last = data?.days[data.days.length - 1]?.date;
  const groups: Group[] = data
    ? [
        { key: "overdue", title: "Overdue", tasks: data.overdue, tone: "red" },
        ...data.days.map((d) => ({
          key: d.date,
          title: dayTitle(d.date, data.today),
          tasks: d.tasks,
          hideDue: true,
          extra: d.ghosts.length ? (
            <>
              {d.ghosts.map((g) => (
                <GhostRow key={`${g.task_id}-${g.date}`} ghost={g} task={byId.get(g.task_id)} />
              ))}
            </>
          ) : undefined,
        })),
      ]
    : [];
  return (
    <PanelFrame
      title="Upcoming"
      sub={data && last ? `${formatShort(data.today)} to ${formatShort(last, data.today)}` : ""}
    >
      <AddLine placeholder="Add a task: Book flights fri #home" />
      {data ? (
        <TaskGroups groups={groups} compact={compact} typeOf={typeOfTask} />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

export function InboxPanel() {
  const { data } = useTasks({ inbox: true, top_level: true, sort: "created", order: "desc" });
  const compact = useCompact();
  const go = useGo();
  usePageContext({ projectId: null, areaId: null }, []);
  return (
    <PanelFrame
      title="Inbox"
      sub={data ? `${data.length} to file` : undefined}
      actions={
        compact && data && data.length > 0 ? (
          <button
            type="button"
            className="btn btn-sm"
            title="Slate files these by the rules in How I work"
            onClick={() => composer.fill("Triage my Inbox by my rules")}
          >
            <span className="caret" />
            Triage with Slate
          </button>
        ) : (
          <button type="button" className="btn-ghost btn-sm" onClick={() => go("/review")}>
            Review queue
          </button>
        )
      }
    >
      <AddLine />
      {data ? (
        <TaskGroups
          compact={compact}
          typeOf={typeOfTask}
          groups={[{ key: "inbox", tasks: data }]}
          empty={<Empty title="Inbox zero" body="New items without a project land here." />}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

export function AllPanel() {
  const { data } = useTasks({ top_level: true, sort: "due" });
  const compact = useCompact();
  usePageContext({}, []);
  return (
    <PanelFrame title="All items" sub={data ? `${data.length} open` : undefined}>
      <AddLine />
      {data ? (
        <TaskGroups
          compact={compact}
          typeOf={typeOfTask}
          groups={STATUSES.filter((s) => s.value !== "done" && s.value !== "canceled").map((s) => ({
            key: s.value,
            title: s.label,
            tasks: data.filter((t) => t.status === s.value),
          }))}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

export function ProjectsPanel() {
  const lookups = useLookups();
  const go = useGo();
  const areas = [...lookups.areas.values()];
  const projects = [...lookups.projects.values()];
  return (
    <PanelFrame title="Projects" sub={projects.length ? `${projects.length} in all` : undefined}>
      {projects.length === 0 && <RowsSkeleton />}
      {areas.map((area) => {
        const own = projects.filter((p) => p.area_id === area.id);
        if (!own.length) return null;
        return (
          <section key={area.id} className="mt-5 first:mt-2">
            <h2 className="flex items-center gap-2 border-b border-line px-5 pb-1.5 text-ui font-semibold">
              <Dot color={area.color} />
              {area.name}
            </h2>
            {own.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => go(`/projects/${p.id}`)}
                className="flex h-11 w-full items-center gap-3 border-b border-line/70 bg-panel px-5 text-left hover:bg-hover"
              >
                <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">
                  {p.name}
                </span>
                <span className="text-meta text-ink3">
                  {p.status === "planned" ? "Planned" : `${p.open_count} open`}
                </span>
                <span className="text-meta text-ink3">
                  <ProgressBar done={p.progress_done} total={p.progress_total} />
                </span>
              </button>
            ))}
          </section>
        );
      })}
    </PanelFrame>
  );
}

export function ProjectPanel({ id }: { id: string }) {
  const lookups = useLookups();
  const today = useToday();
  const compact = useCompact();
  const board = useDesk((s) => s.board);
  const setBoard = useDesk((s) => s.setBoard);
  const project = lookups.projects.get(id);
  const area = project?.area_id ? lookups.areas.get(project.area_id) : undefined;
  const { data: tasks } = useTasks(
    { project_id: id, top_level: true, include_closed: true, sort: "due" },
    Boolean(project),
  );
  usePageContext({ projectId: id, areaId: null, toggleView: () => setBoard(!board) }, [id, board]);

  const open = (tasks ?? []).filter((t) => t.status !== "done" && t.status !== "canceled");
  const closed = (tasks ?? []).filter((t) => t.status === "done" || t.status === "canceled");
  const groups: Group[] = [
    ...STATUSES.filter((s) => s.value !== "done" && s.value !== "canceled").map((s) => ({
      key: s.value,
      title: s.label,
      tasks: open.filter((t) => t.status === s.value && !t.recurrence),
    })),
    { key: "recurring", title: "Recurring", tasks: open.filter((t) => t.recurrence) },
    { key: "closed", title: "Done and canceled", tasks: closed },
  ];
  const days = project?.target_date && today ? diffDays(project.target_date, today) : null;

  return (
    <PanelFrame
      wide={board}
      title={project?.name ?? <span className="skel inline-block h-4 w-36 align-middle" />}
      sub={area?.name}
      actions={
        <div className="seg" role="group" aria-label="View">
          <button type="button" aria-pressed={!board} onClick={() => setBoard(false)}>
            <IconList size={14} />
            List
          </button>
          <button type="button" aria-pressed={board} onClick={() => setBoard(true)}>
            <IconBoard size={14} />
            Board
          </button>
        </div>
      }
    >
      <div className="flex min-h-[52px] flex-wrap items-center gap-x-4 gap-y-1 px-5 pt-3 text-ui text-ink2">
        {project && (
          <>
            <ProgressBar done={project.progress_done} total={project.progress_total} />
            {project.target_date && (
              <span className={days !== null && days < 0 ? "text-red" : ""}>
                Target {formatShort(project.target_date, today)}
                {days !== null && days >= 0 && `, in ${days}d`}
              </span>
            )}
            {project.description && (
              <p className="w-full max-w-[68ch] pb-1 text-ink3">{project.description}</p>
            )}
          </>
        )}
      </div>
      <div className={board ? "max-w-[620px]" : ""}>
        <AddLine placeholder={project ? `Add to ${project.name}: Call Sam fri p2` : undefined} />
      </div>
      {tasks ? (
        board ? (
          <Board tasks={tasks} />
        ) : (
          <TaskGroups
            groups={groups}
            hideWhere
            compact={compact}
            typeOf={typeOfTask}
            empty={<Empty title="Nothing here yet" body="Add the first item above." />}
          />
        )
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

/** Every item of one user-defined type, such as Habits. */
export function TypePanel({ id }: { id: string }) {
  const type = useDesk((s) => s.types.find((t) => t.id === id));
  const { data } = useTasks({ top_level: true, sort: "due" });
  const compact = useCompact();
  const go = useGo();
  usePageContext({}, []);
  const own = (data ?? []).filter((t) => typeOfTask(t).id === id);
  return (
    <PanelFrame
      title={
        <span className="flex items-center gap-2">
          {type && <TypeTile type={type} />}
          {type?.plural ?? "Type"}
        </span>
      }
      sub={data ? `${own.length} open` : undefined}
      actions={
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => go(`/settings/types/${id}`)}
        >
          Edit type
        </button>
      }
    >
      {type && (
        <p className="max-w-[62ch] px-5 pt-3 font-serif text-body leading-[22px] text-ink2">
          {type.description}
        </p>
      )}
      {data ? (
        <TaskGroups
          compact={compact}
          groups={[{ key: "type", tasks: own }]}
          empty={<Empty title={`No ${type?.plural.toLowerCase() ?? "items"} yet`} />}
        />
      ) : (
        <RowsSkeleton />
      )}
    </PanelFrame>
  );
}

export function NotesPanel() {
  const notes = useDesk((s) => s.notes);
  const addNote = useDesk((s) => s.addNote);
  const compact = useCompact();
  const [draft, setDraft] = useState("");
  return (
    <PanelFrame title="Notes" sub={`${notes.length} kept`}>
      <form
        className="px-3 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          addNote(draft.trim());
          setDraft("");
        }}
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label="Write a note"
          placeholder="Write a note: something to remember, not to do"
          className="h-[42px] w-full rounded-md border border-transparent px-2.5 text-body outline-none hover:border-line focus:border-line2 focus:bg-panel desk:text-ui"
        />
      </form>
      <div className="mt-2 border-t border-line">
        {notes.map((n) => (
          <NoteRow key={n.id} note={n} compact={compact} />
        ))}
      </div>
      <p className="px-5 py-4 text-meta text-ink3">
        Notes have no status or due date, so they stay out of Today and Upcoming.
      </p>
    </PanelFrame>
  );
}

const SOURCE = { typed: "Typed", voice: "From a voice memo", image: "From an image" } as const;

export function NotePanel({ id }: { id: string }) {
  const note = useDesk((s) => s.notes.find((n) => n.id === id));
  const saveNote = useDesk((s) => s.saveNote);
  const tasks = useTasksById();
  const lookups = useLookups();
  const today = useToday();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(note?.body ?? "");
  if (!note) {
    return (
      <PanelFrame title="Note" back={{ label: "Notes", to: "/notes" }}>
        <Empty title="This note does not exist" />
      </PanelFrame>
    );
  }
  const project = note.project_id ? lookups.projects.get(note.project_id) : undefined;
  const linked = note.linked_task_ids.map((t) => tasks.get(t)).filter((t) => t !== undefined);
  const save = () => {
    setEditing(false);
    if (value !== note.body) saveNote(note.id, value);
  };
  return (
    <PanelFrame title="" sub={note.key} back={{ label: "Notes", to: "/notes" }}>
      <article className="px-6 pt-6">
        <h2 className="font-serif text-heading text-ink">{note.title}</h2>
        <p className="mt-1 flex items-center gap-1.5 text-meta text-ink3">
          {note.source === "voice" && <IconMic size={12} />}
          {SOURCE[note.source]}, {formatRelative(note.updated_at)}
          {project ? `, in ${project.name}` : ""}
        </p>
        {editing ? (
          <textarea
            // biome-ignore lint/a11y/noAutofocus: opened by a click to type
            autoFocus
            value={value}
            aria-label="Note"
            onChange={(e) => setValue(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
                e.preventDefault();
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
            className="mt-4 block min-h-[180px] w-full resize-none rounded-md bg-hover/60 p-3 font-serif text-prose outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setValue(note.body);
              setEditing(true);
            }}
            className="-mx-2 mt-3 block w-[calc(100%+16px)] rounded-md px-2 py-1 text-left hover:bg-hover/60"
          >
            {note.body.trim() ? (
              <div className="md max-w-[62ch]">
                <ReactMarkdown skipHtml>{note.body}</ReactMarkdown>
              </div>
            ) : (
              <span className="font-serif text-prose text-ink3">Write the note</span>
            )}
          </button>
        )}
      </article>
      {linked.length > 0 && (
        <section className="mt-7">
          <h3 className="border-b border-line px-5 pb-1.5 text-ui font-semibold">Linked</h3>
          {linked.map((t) => (
            <TaskRow key={t.id} task={t} today={today} lookups={lookups} compact />
          ))}
        </section>
      )}
    </PanelFrame>
  );
}
