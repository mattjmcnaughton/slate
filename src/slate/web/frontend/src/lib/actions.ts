import { useQueryClient } from "@tanstack/react-query";
import { useUI } from "../stores/ui";
import type { Placement, TaskPatch, TaskStatus } from "./api";
import {
  findTask,
  useCompleteTask,
  useDeleteTasks,
  usePatchTask,
  useRankTask,
  useReopenTask,
} from "./queries";

/** Where `id` goes one step up or down among `ids`, or to the top or bottom. */
function stepPlacement(
  ids: string[],
  id: string,
  step: "up" | "down" | "top" | "bottom",
): Placement | null {
  const at = ids.indexOf(id);
  if (at < 0) return null;
  if (step === "top") return at === 0 ? null : { before: ids[0] };
  if (step === "bottom") return at === ids.length - 1 ? null : { after: ids[ids.length - 1] };
  if (step === "up") return at === 0 ? null : { before: ids[at - 1] };
  return at === ids.length - 1 ? null : { after: ids[at + 1] };
}

/** Task commands shared by keys, menus, the palette, the board, and the detail pane. */
export function useTaskActions() {
  const qc = useQueryClient();
  const patch = usePatchTask();
  const complete = useCompleteTask();
  const reopen = useReopenTask();
  const remove = useDeleteTasks();
  const rankTask = useRankTask();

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
    /**
     * Move an item in the ranked list or board on screen: a step up or down, to the top
     * or bottom of its group, or (on a board) to the next column left or right.
     * Returns false when there is nothing on screen to move it in.
     */
    move: (id: string, step: "up" | "down" | "top" | "bottom" | "left" | "right") => {
      const ranked = useUI.getState().rankGroups;
      const at = ranked?.groups.findIndex((g) => g.ids.includes(id)) ?? -1;
      if (!ranked || at < 0) return false;
      const group = ranked.groups[at];
      if (step === "left" || step === "right") {
        const next = ranked.groups[at + (step === "left" ? -1 : 1)]?.status;
        if (!next || !group.status) return false;
        const task = findTask(qc, id);
        if (next === "done" && task?.recurrence) {
          useUI.getState().toast({
            tone: "warn",
            message: "Repeating items finish a run with E and move to their next date.",
          });
        } else if (next === "done") complete.mutate(id);
        else rankTask.mutate({ id, to: { order: ranked.order, status: next } });
        return true;
      }
      const to = stepPlacement(group.ids, id, step);
      if (to) rankTask.mutate({ id, to: { ...to, order: ranked.order } });
      return true;
    },
  };
}
