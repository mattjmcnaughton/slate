import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Task } from "../lib/api";
import { usePatchTask } from "../lib/queries";
import { type MenuKind, useUI } from "../stores/ui";

/**
 * Double-click (double-tap on a phone) a part of a row or card to change it in place: the
 * title becomes a field, and the date, priority, and project open their menus there. A
 * single click still opens the item. Parts are marked with `data-edit`.
 */
export type EditPart = "title" | "priority" | "due" | "project";

const MENUS: Record<Exclude<EditPart, "title">, MenuKind> = {
  priority: "priority",
  due: "due",
  project: "project",
};

/** How long a click on an editable part waits for a second click before it opens. */
export const DOUBLE_CLICK_MS = 250;

let pending: { key: string; timer: number } | null = null;

function cancelPending() {
  if (pending) window.clearTimeout(pending.timer);
  pending = null;
}

/**
 * A click on a row or card. A click on an editable part waits a moment: a second click on
 * the same part edits it, else the item opens. Any other click opens it at once. Taps count
 * by time, since phones do not reliably send double-clicks.
 */
export function openOrEdit(e: React.MouseEvent, id: string, open: () => void) {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-edit]");
  const part = el?.dataset.edit as EditPart | undefined;
  const key = `${id}:${part}`;
  // Some input sends a double-click as one click that counts two.
  const second = pending?.key === key || e.detail === 2;
  cancelPending();
  if (!el || !part) return open();
  if (second) return editPart(id, part, el);
  pending = {
    key,
    timer: window.setTimeout(() => {
      pending = null;
      open();
    }, DOUBLE_CLICK_MS),
  };
}

function editPart(id: string, part: EditPart, el: HTMLElement) {
  const ui = useUI.getState();
  ui.select(id);
  if (part === "title") return ui.setEditing(id);
  const r = el.getBoundingClientRect();
  ui.openMenu({ kind: MENUS[part], taskIds: [id], anchor: { x: r.left, y: r.bottom + 4 } });
}

// The field swallows the events its row uses to open, swipe, drag, and take keys.
const stop = (e: React.SyntheticEvent) => e.stopPropagation();

/**
 * The item's title, which becomes a field while it is being edited. Enter or clicking
 * away saves; Escape puts the title back.
 */
export function InlineTitle({
  task,
  className,
  wrap,
}: {
  task: Task;
  /** Classes for the title text. */
  className: string;
  /** The field wraps and grows, as a card's title does, instead of scrolling. */
  wrap?: boolean;
}) {
  const editing = useUI((s) => s.editingId === task.id);
  if (!editing) {
    return (
      <span data-edit="title" className={className}>
        {task.title}
      </span>
    );
  }
  return <TitleField task={task} wrap={wrap} />;
}

function TitleField({ task, wrap }: { task: Task; wrap?: boolean }) {
  const patch = usePatchTask();
  const [value, setValue] = useState(task.title);
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const done = useRef(false);

  // Focus while the tap that asked is still being handled, so a phone shows its keyboard,
  // with the caret at the end: a stray key then adds to the title instead of replacing it.
  useLayoutEffect(() => {
    const el = ref.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (wrap && el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
  });

  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    const v = value.trim();
    if (save && v && v !== task.title) patch.mutate({ id: task.id, patch: { title: v } });
    useUI.getState().setEditing(null);
  };

  const Field = wrap ? "textarea" : "input";
  return (
    <Field
      ref={ref}
      rows={wrap ? 1 : undefined}
      value={value}
      aria-label={`Title of ${task.title}`}
      enterKeyHint="done"
      onChange={(e) => setValue(e.target.value.replace(/\n/g, ""))}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        stop(e);
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
      onClick={stop}
      onDoubleClick={stop}
      onMouseDown={stop}
      onPointerDown={stop}
      onTouchStart={stop}
      onTouchMove={stop}
      onTouchEnd={stop}
      className={`min-w-0 flex-1 select-text rounded-sm bg-panel px-1 text-ink outline-none ring-1 ring-line2 focus:ring-ink/40 ${
        wrap ? "-mx-1 resize-none overflow-hidden leading-snug" : ""
      }`}
    />
  );
}
