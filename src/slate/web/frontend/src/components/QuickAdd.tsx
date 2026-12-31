import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { ParseResult } from "../lib/api";
import { deadlineTone, formatDue, formatTime } from "../lib/dates";
import { capture } from "../lib/outbox";
import { qk, useLookups, useParse, useToday } from "../lib/queries";
import { buildSpans } from "../lib/tokens";
import { useUI } from "../stores/ui";
import {
  Dot,
  IconAppointment,
  IconDeadline,
  IconPlus,
  IconRepeat,
  PriorityIcon,
  StatusIcon,
  priorityLabel,
  statusLabel,
} from "./icons";

/**
 * Words the parser understood get the agent's marigold tint, whatever their kind;
 * the preview chips below say what each one became. Unknown ones are dashed.
 */
export function tokenStyle(_kind: string, unresolved: boolean): React.CSSProperties {
  return {
    color: "rgb(var(--ink))",
    background: "rgb(var(--accent) / 0.3)",
    boxShadow: "0 0 0 2px rgb(var(--accent) / 0.3)",
    borderRadius: 3,
    textDecoration: unresolved ? "underline dashed rgb(var(--red))" : undefined,
    textUnderlineOffset: 3,
  };
}

/**
 * File one typed line by hand, with no model: kept on this device and sent at once
 * (lib/outbox.ts), placed by the list on screen (its project, area, day, or type). The
 * server reads the line again exactly. Returns false, with a toast, for a line that is
 * known to have no title.
 */
export function useAddTyped() {
  const qc = useQueryClient();
  return (
    value: string,
    opts: {
      defaults?: { projectId?: string | null; areaId?: string | null; parentId?: string };
      /** Named in the toast: "Added SLT-4 to Today". */
      where?: string;
      quiet?: boolean;
    } = {},
  ): boolean => {
    const { defaults } = opts;
    const { page, toast } = useUI.getState();
    // The preview, when it has caught up with the typing, already knows.
    const read = qc.getQueryData<ParseResult>(qk.parse(value));
    if (read && !read.title.trim()) {
      toast({ tone: "error", message: "Add a title as well as the date, project, or labels." });
      return false;
    }
    const projectId = defaults?.projectId !== undefined ? defaults.projectId : page.projectId;
    const areaId = defaults?.areaId !== undefined ? defaults.areaId : page.areaId;
    const sub = Boolean(defaults?.parentId);
    capture(qc, {
      where: opts.where,
      quiet: opts.quiet,
      body: {
        text: value,
        // An unknown #project or @label in the line is made, as the preview said.
        create_missing: true,
        project_id: projectId ?? null,
        area_id: projectId ? null : (areaId ?? null),
        parent_id: defaults?.parentId ?? null,
        // On Today, a line typed without a date belongs to today.
        due_today: Boolean(page.dueToday) && !sub,
      },
    });
    return true;
  };
}

interface Props {
  variant: "inline" | "modal" | "subtask";
  /** Overrides the page defaults (used for subtasks). */
  defaults?: { projectId?: string | null; areaId?: string | null; parentId?: string };
  onDone?: () => void;
  autoFocus?: boolean;
  placeholder?: string;
}

export function QuickAdd({ variant, defaults, onDone, autoFocus, placeholder }: Props) {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const addTyped = useAddTyped();
  const today = useToday();
  const parsed = useParse(text);
  const data = text.trim() ? parsed.data : undefined;
  const spans = buildSpans(text, data?.tokens ?? []);

  // Let the global "c" key focus this line instead of opening the modal.
  useEffect(() => {
    if (variant !== "inline") return;
    const focus = () => inputRef.current?.focus();
    useUI.getState().setInlineQuickAdd(focus);
    return () => {
      if (useUI.getState().inlineQuickAdd === focus) useUI.getState().setInlineQuickAdd(null);
    };
  }, [variant]);

  const syncScroll = () => {
    if (overlayRef.current && inputRef.current) {
      overlayRef.current.scrollLeft = inputRef.current.scrollLeft;
    }
  };

  const submit = () => {
    if (!text.trim()) return;
    if (!addTyped(text, { defaults, quiet: variant === "subtask" })) return;
    setText("");
    onDone?.();
  };

  const compact = variant === "subtask";
  const textCls = compact ? "text-ui" : "text-body desk:text-body";
  const pad = compact ? "py-1.5 pl-7 pr-2" : "py-2.5 pl-9 pr-3";

  return (
    <div className={variant === "inline" ? "group" : ""}>
      <div
        className={`relative flex items-center rounded-md ${
          variant === "modal"
            ? ""
            : "border border-transparent hover:border-line focus-within:border-line2 focus-within:bg-panel"
        }`}
      >
        <span
          className={`pointer-events-none absolute text-ink3 group-focus-within:text-ink ${
            compact ? "left-1.5" : "left-3"
          }`}
        >
          <IconPlus size={compact ? 14 : 16} />
        </span>
        <div
          ref={overlayRef}
          aria-hidden
          className={`input-mirror pointer-events-none absolute inset-0 overflow-hidden whitespace-pre ${pad} ${textCls} text-ink`}
        >
          {spans.map((s) =>
            s.kind ? (
              <span key={s.start} style={tokenStyle(s.kind, s.unresolved)}>
                {s.text}
              </span>
            ) : (
              <span key={s.start}>{s.text}</span>
            ),
          )}
        </div>
        <input
          ref={inputRef}
          value={text}
          // biome-ignore lint/a11y/noAutofocus: the modal and subtask line open to type
          autoFocus={autoFocus}
          aria-label="Add a task"
          spellCheck={false}
          autoComplete="off"
          placeholder={placeholder ?? "Add a task: Call Sam fri 5pm #home p2"}
          onChange={(e) => {
            setText(e.target.value);
            requestAnimationFrame(syncScroll);
          }}
          onScroll={syncScroll}
          onKeyUp={syncScroll}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape" && variant !== "modal") {
              e.preventDefault();
              if (text) setText("");
              else e.currentTarget.blur();
            }
          }}
          className={`relative w-full bg-transparent text-transparent caret-[rgb(var(--ink))] outline-none ${pad} ${textCls}`}
        />
      </div>
      {data && text.trim() && <Preview data={data} today={today} compact={compact} />}
    </div>
  );
}

function Preview({
  data,
  today,
  compact,
}: {
  data: ParseResult;
  today?: string;
  compact: boolean;
}) {
  const lookups = useLookups();
  const project = data.project_id ? lookups.projects.get(data.project_id) : undefined;
  const area = data.area_id ? lookups.areas.get(data.area_id) : undefined;
  const items: React.ReactNode[] = [];

  if (data.due_date && today) {
    items.push(
      <span key="due" className="chip">
        {formatDue(data.due_date, today)}
        {data.due_time ? ` ${formatTime(data.due_time)}` : ""}
      </span>,
    );
  }
  if (data.deadline && today) {
    items.push(
      <span key="deadline" className="chip">
        <IconDeadline size={12} className={deadlineTone(data.deadline, today)} />
        by {formatDue(data.deadline, today)}
      </span>,
    );
  }
  if (data.recurrence) {
    items.push(
      <span key="rec" className="chip">
        <IconRepeat size={12} />
        {data.recurrence.text}
        {data.recurrence.mode === "after_completion" ? " after done" : ""}
      </span>,
    );
  }
  if (project || area) {
    items.push(
      <span key="where" className="chip">
        <Dot color={project?.color ?? area?.color ?? "rgb(var(--ink3))"} size={7} />
        {project?.name ?? area?.name}
      </span>,
    );
  }
  if (data.unknown_project) {
    items.push(
      <span key="newp" className="chip border-dashed">
        Create project ‘{data.unknown_project}’
      </span>,
    );
  }
  for (const id of data.label_ids) {
    const l = lookups.labels.get(id);
    if (l)
      items.push(
        <span key={`l${id}`} className="chip">
          <Dot color={l.color} size={6} />
          {l.name}
        </span>,
      );
  }
  for (const name of data.unknown_labels) {
    items.push(
      <span key={`nl${name}`} className="chip border-dashed">
        Create label ‘{name}’
      </span>,
    );
  }
  if (data.priority) {
    items.push(
      <span key="pri" className="chip">
        <PriorityIcon priority={data.priority} size={12} />
        {priorityLabel(data.priority)}
      </span>,
    );
  }
  if (data.appointment) {
    items.push(
      <span key="appt" className="chip">
        <IconAppointment size={12} className="text-plum" />
        Appointment
      </span>,
    );
  }
  if (data.status) {
    items.push(
      <span key="st" className="chip">
        <StatusIcon status={data.status} size={12} />
        {statusLabel(data.status)}
      </span>,
    );
  }

  return (
    <div
      className={`flex flex-wrap items-center gap-1.5 pb-1 ${compact ? "pl-7 pt-1" : "pl-9 pt-1.5"}`}
    >
      <span className="mr-0.5 max-w-[22rem] truncate text-meta text-ink2">
        {data.title || <span className="text-ink3">Needs a title</span>}
      </span>
      {items}
      <span className="ml-auto hidden items-center gap-1 text-meta text-ink3 desk:flex">
        <kbd className="kbd">↵</kbd> to add
      </span>
    </div>
  );
}

/** The quick-add dialog for "c" where the page has no inline line, and the phone + button. */
export function QuickAddModal() {
  const open = useUI((s) => s.quickAdd);
  const close = () => useUI.getState().setQuickAdd(false);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-scrim desk:items-start desk:pt-[16vh]">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 cursor-default"
        onClick={close}
      />
      <div
        role="dialog"
        aria-label="Add a task"
        className="popover anim-sheet relative w-full rounded-b-none px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 desk:anim-rise desk:w-[620px] desk:rounded-lg desk:pb-2"
      >
        <QuickAdd variant="modal" autoFocus onDone={close} />
      </div>
    </div>
  );
}
