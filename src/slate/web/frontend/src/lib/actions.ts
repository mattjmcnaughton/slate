import { useQueryClient } from "@tanstack/react-query";
import type { TaskPatch, TaskStatus } from "./api";
import { findTask, useCompleteTask, useDeleteTasks, usePatchTask, useReopenTask } from "./queries";

/** Task commands shared by keys, menus, the palette, the board, and the detail pane. */
export function useTaskActions() {
  const qc = useQueryClient();
  const patch = usePatchTask();
  const complete = useCompleteTask();
  const reopen = useReopenTask();
  const remove = useDeleteTasks();

  const isClosed = (id: string) => {
    const s = findTask(qc, id)?.status;
    return s === "done" || s === "canceled";
  };

  return {
    patch: (ids: string[], body: TaskPatch) => {
      for (const id of ids) patch.mutate({ id, patch: body });
    },
    toggleComplete: (ids: string[]) => {
      // Mixed selections complete everything first, like Linear.
      const allClosed = ids.every(isClosed);
      for (const id of ids) {
        if (allClosed) reopen.mutate(id);
        else if (!isClosed(id)) complete.mutate(id);
      }
    },
    setStatus: (ids: string[], status: TaskStatus) => {
      for (const id of ids) {
        const t = findTask(qc, id);
        if (t?.status === status) continue;
        if (status === "done") {
          // Complete goes through the run logic (repeating tasks roll forward).
          complete.mutate(id);
        } else {
          patch.mutate({ id, patch: { status } });
        }
      }
    },
    /** Gone at once, with Undo in the toast; nothing asks first. */
    remove,
  };
}
