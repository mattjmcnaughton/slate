import {
  type DragEndEvent,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  type UniqueIdentifier,
  closestCorners,
  getFirstCollision,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import type { Placement } from "../lib/api";

/**
 * Arrow keys move a sortable item among its neighbours. An item that is only draggable
 * (a list in date order) moves to the nearest place to drop it in the arrow's direction.
 */
const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  const sorted = sortableKeyboardCoordinates(event, args);
  if (sorted) return sorted;
  const { active, collisionRect: from, droppableRects, droppableContainers, over } = args.context;
  if (!active || !from) return undefined;
  const ahead: Record<string, (r: { top: number; left: number }) => boolean> = {
    ArrowDown: (r) => r.top > from.top,
    ArrowUp: (r) => r.top < from.top,
    ArrowRight: (r) => r.left > from.left,
    ArrowLeft: (r) => r.left < from.left,
  };
  const inDirection = ahead[event.code];
  if (!inDirection) return undefined;
  const candidates = droppableContainers.getEnabled().filter((c) => {
    const r = droppableRects.get(c.id);
    return c.id !== over?.id && r !== undefined && inDirection(r);
  });
  const hits = closestCorners({
    active,
    collisionRect: from,
    droppableRects,
    droppableContainers: candidates,
    pointerCoordinates: null,
  });
  const id = getFirstCollision(hits, "id");
  const rect = id !== null ? droppableRects.get(id) : undefined;
  return rect ? { x: rect.left, y: rect.top } : undefined;
};

/**
 * How things are picked up for reordering: a mouse drag of a few pixels, a long press on
 * a phone (so scrolling and swiping still work), or Space on a focused grip, then arrows.
 */
export function useRankSensors() {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates }),
  );
}

let droppedAt = 0;

/** Call when a drag ends, so the click the drop makes does not open what was dragged. */
export function markDropped() {
  droppedAt = Date.now();
}

/** In onClickCapture: swallow the click that ends a drag. */
export function swallowDropClick(e: React.MouseEvent) {
  if (Date.now() - droppedAt < 300) {
    e.stopPropagation();
    e.preventDefault();
  }
}

/** Where an item dropped at `index` of `ids` (which already includes it) now sits. */
export function placementAt(ids: UniqueIdentifier[], index: number): Placement {
  if (index > 0) return { after: String(ids[index - 1]) };
  if (ids.length > 1) return { before: String(ids[1]) };
  return {};
}

/** The placement for a drop within one list: null when nothing moved. */
export function dropWithin(ids: UniqueIdentifier[], e: DragEndEvent): Placement | null {
  const from = ids.indexOf(e.active.id);
  const to = e.over ? ids.indexOf(e.over.id) : -1;
  if (from < 0 || to < 0 || from === to) return null;
  return to < from ? { before: String(ids[to]) } : { after: String(ids[to]) };
}

/** The six-dot handle: drag it, or focus it and press Space, then the arrows. */
export function Grip({
  label,
  hint = "Drag to reorder (Alt ↑ ↓)",
  className = "",
  ...rest
}: {
  label: string;
  /** The tooltip. */
  hint?: string;
  className?: string;
  ref?: React.Ref<HTMLSpanElement>;
} & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      {...rest}
      // dnd-kit's attributes make it focusable with role="button".
      aria-label={label}
      title={hint}
      className={`flex cursor-grab touch-none items-center justify-center rounded text-ink3 outline-none hover:bg-hover hover:text-ink2 focus-visible:ring-2 focus-visible:ring-ink/30 active:cursor-grabbing ${className}`}
    >
      <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden>
        {[2.5, 7, 11.5].map((y) => (
          <g key={y}>
            <circle cx="2.5" cy={y} r="1.2" />
            <circle cx="7.5" cy={y} r="1.2" />
          </g>
        ))}
      </svg>
    </span>
  );
}
