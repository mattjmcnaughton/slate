import { useEffect, useRef } from "react";
import { keyLabels } from "../lib/keys";
import { useUI } from "../stores/ui";
import { IconClose } from "./icons";

export function Keys({ keys }: { keys: string }) {
  return (
    <span className="inline-flex gap-1">
      {keyLabels(keys).map((k, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static key chips
        <kbd key={i} className="kbd">
          {k}
        </kbd>
      ))}
    </span>
  );
}

/**
 * Short messages such as "Added" and "Applied · Undo". They stay clear of the composer
 * in every layout: under the header on a phone, and at the foot of the list (never over
 * Slate's column) on a desk. `above` is for a phone with the conversation open: they sit
 * just above the box they are placed over, so they cover neither it nor the header.
 */
export function Toasts({ above }: { above?: boolean }) {
  const toasts = useUI((s) => s.toasts);
  const dismiss = useUI((s) => s.dismissToast);
  return (
    <div
      aria-live="polite"
      className={`pointer-events-none z-[60] flex flex-col items-center gap-2 px-3 ${
        above
          ? "absolute inset-x-0 bottom-full pb-2"
          : "fixed inset-x-0 top-[calc(56px+env(safe-area-inset-top))] desk:bottom-10 desk:left-nav desk:top-auto desk:items-start desk:px-5"
      }`}
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={`popover anim-rise pointer-events-auto flex max-w-[420px] items-center gap-3 px-3.5 py-2 text-ui ${
            t.tone === "error" ? "text-red" : t.tone === "warn" ? "text-amber" : "text-ink"
          }`}
        >
          <span className="min-w-0 flex-1">{t.message}</span>
          {t.action && (
            <button
              type="button"
              className="font-medium text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
              onClick={() => {
                t.action?.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss"
            className="text-ink3 hover:text-ink"
            onClick={() => dismiss(t.id)}
          >
            <IconClose size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function ConfirmDialog() {
  const confirm = useUI((s) => s.confirm);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (confirm) ref.current?.focus();
  }, [confirm]);
  if (!confirm) return null;
  const close = () => useUI.getState().setConfirm(null);
  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center bg-scrim px-4">
      <button
        type="button"
        aria-label="Cancel"
        className="absolute inset-0 cursor-default"
        onClick={close}
      />
      <div
        role="alertdialog"
        aria-label={confirm.title}
        className="popover anim-rise relative w-full max-w-[400px] p-5"
      >
        <h2 className="text-body font-semibold">{confirm.title}</h2>
        {confirm.body && <p className="mt-1.5 text-ui leading-relaxed text-ink2">{confirm.body}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={close}
            className="h-8 rounded-md border border-line2 px-3 text-ui text-ink2 hover:bg-hover"
          >
            Cancel
          </button>
          <button
            ref={ref}
            type="button"
            onClick={() => {
              close();
              confirm.onConfirm();
            }}
            className="h-8 rounded-md bg-red px-3 text-ui font-medium text-white hover:opacity-90"
          >
            {confirm.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

const SHEET: { title: string; rows: [string, string][] }[] = [
  {
    title: "Anywhere",
    rows: [
      ["mod+k", "Command palette"],
      ["mod+j", "Ask Slate, or hide it"],
      ["c", "Add to the list on screen"],
      ["r", "Record a voice memo"],
      ["/", "Search"],
      ["?", "This sheet"],
      ["escape", "Close the top layer"],
    ],
  },
  {
    title: "In Slate's box",
    rows: [
      ["enter", "Ask Slate"],
      ["mod+enter", "Add as typed"],
      ["shift+enter", "New line"],
    ],
  },
  {
    title: "Go to",
    rows: [
      ["g t", "Today"],
      ["g u", "Upcoming"],
      ["g c", "Calendar"],
      ["g n", "Triage"],
      ["g a", "All items"],
      ["g r", "Review"],
      ["g p", "Projects"],
    ],
  },
  {
    title: "On a project",
    rows: [["shift+e", "Edit the project"]],
  },
  {
    title: "In lists",
    rows: [
      ["j", "Next item"],
      ["k", "Previous item"],
      ["enter", "Open"],
      ["t", "Edit the title in place"],
      ["x", "Select (multi)"],
      ["e", "Complete"],
      ["s", "Status"],
      ["p", "Priority"],
      ["d", "Due date"],
      ["l", "Labels"],
      ["m", "Move to project"],
      ["a", "Assign"],
      ["v", "List or board"],
      ["alt+arrowup", "Move up in the order"],
      ["alt+arrowdown", "Move down in the order"],
      ["alt+shift+arrowup", "Move to the top"],
      ["alt+shift+arrowdown", "Move to the bottom"],
      ["alt+arrowright", "Next column (board)"],
      ["backspace", "Delete"],
    ],
  },
  {
    title: "In Review",
    rows: [
      ["j", "Next change"],
      ["k", "Previous change"],
      ["a", "Apply"],
      ["x", "Dismiss"],
    ],
  },
];

export function ShortcutSheet() {
  const open = useUI((s) => s.shortcuts);
  if (!open) return null;
  const close = () => useUI.getState().setShortcuts(false);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim px-4">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 cursor-default"
        onClick={close}
      />
      <div
        role="dialog"
        aria-label="Keyboard shortcuts"
        className="popover anim-rise relative max-h-[80vh] w-full max-w-[640px] overflow-y-auto p-5"
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-body font-semibold">Keyboard shortcuts</h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="text-ink3 hover:text-ink"
          >
            <IconClose />
          </button>
        </div>
        <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {SHEET.map((group) => (
            <section key={group.title}>
              <h3 className="mb-1.5 text-meta font-medium text-ink3">{group.title}</h3>
              {group.rows.map(([keys, label]) => (
                <div key={keys} className="flex h-7 items-center justify-between text-ui text-ink2">
                  <span>{label}</span>
                  <Keys keys={keys} />
                </div>
              ))}
            </section>
          ))}
        </div>
        <p className="mt-4 text-meta text-ink3">
          Menus take digit keys: press s then 3 for In progress.
        </p>
      </div>
    </div>
  );
}
