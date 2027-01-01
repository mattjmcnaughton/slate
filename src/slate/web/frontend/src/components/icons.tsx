import type { Priority, TaskStatus } from "../lib/api";

export const STATUSES: { value: TaskStatus; label: string }[] = [
  { value: "backlog", label: "Backlog" },
  { value: "todo", label: "Todo" },
  { value: "in_progress", label: "In progress" },
  { value: "done", label: "Done" },
  { value: "canceled", label: "Canceled" },
];

export const PRIORITIES: { value: Priority; label: string }[] = [
  { value: 0, label: "No priority" },
  { value: 1, label: "Urgent" },
  { value: 2, label: "High" },
  { value: 3, label: "Medium" },
  { value: 4, label: "Low" },
];

export const statusLabel = (s: TaskStatus) => STATUSES.find((x) => x.value === s)?.label ?? s;
export const priorityLabel = (p: number) => PRIORITIES.find((x) => x.value === p)?.label ?? "";

const STATUS_COLOR: Record<TaskStatus, string> = {
  backlog: "text-ink3",
  todo: "text-ink2",
  in_progress: "text-blue",
  done: "text-done",
  canceled: "text-ink3",
};

/** Linear-style status circles: dashed, empty, half, check, x. */
export function StatusIcon({ status, size = 14 }: { status: TaskStatus; size?: number }) {
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 14 14",
    className: `shrink-0 ${STATUS_COLOR[status]}`,
    "aria-hidden": true,
  } as const;
  switch (status) {
    case "backlog":
      return (
        <svg {...common}>
          <circle
            cx="7"
            cy="7"
            r="5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="2 2.1"
          />
        </svg>
      );
    case "todo":
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
    case "in_progress":
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
        </svg>
      );
    case "done":
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path
            className="anim-check"
            d="M4.4 7.2l1.8 1.8 3.5-3.7"
            fill="none"
            stroke="rgb(var(--panel))"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "canceled":
      return (
        <svg {...common}>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path
            d="M5 5l4 4M9 5l-4 4"
            stroke="rgb(var(--panel))"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}

/** Linear-style signal bars; urgent is a red exclamation box. */
export function PriorityIcon({ priority, size = 14 }: { priority: number; size?: number }) {
  if (priority === 1) {
    return (
      <svg width={size} height={size} viewBox="0 0 14 14" className="shrink-0 text-red" aria-hidden>
        <rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" />
        <path d="M7 3.8v4" stroke="rgb(var(--panel))" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="7" cy="10.2" r="0.95" fill="rgb(var(--panel))" />
      </svg>
    );
  }
  if (priority === 0) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 14 14"
        className="shrink-0 text-ink3"
        aria-hidden
      >
        <path
          d="M2.5 7h2M6 7h2M9.5 7h2"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  const lit = 5 - priority; // high 3, medium 2, low 1
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" className="shrink-0" aria-hidden>
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={2 + i * 3.7}
          y={9 - i * 3}
          width="2.6"
          height={3 + i * 3}
          rx="0.8"
          fill={i < lit ? "rgb(var(--ink2))" : "rgb(var(--line2))"}
        />
      ))}
    </svg>
  );
}

type IconProps = { className?: string; size?: number };

function Icon({ d, className = "", size = 16 }: IconProps & { d: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
      aria-hidden
    >
      <path d={d} />
    </svg>
  );
}

export const IconToday = (p: IconProps) => (
  <Icon {...p} d="M3 4.5h10v8.5H3zM3 7h10M5.5 2.5v2M10.5 2.5v2M8 9.2v1.6" />
);
export const IconUpcoming = (p: IconProps) => (
  <Icon
    {...p}
    d="M3 4.5h10v8.5H3zM3 7h10M5.5 2.5v2M10.5 2.5v2M5.5 9.5h1M7.5 9.5h1M9.5 9.5h1M5.5 11.3h1"
  />
);
export const IconInbox = (p: IconProps) => (
  <Icon {...p} d="M2.5 9l1.8-5.5h7.4L13.5 9v3.5h-11zM2.5 9h3.2l.8 1.5h3l.8-1.5h3.2" />
);
export const IconAll = (p: IconProps) => (
  <Icon {...p} d="M5.5 4.5h8M5.5 8h8M5.5 11.5h8M2.5 4.5h.5M2.5 8h.5M2.5 11.5h.5" />
);
export const IconProjects = (p: IconProps) => (
  <Icon {...p} d="M2.5 4.5l1-1.5h3l1 1.5h6v8h-11zM2.5 6.5h11" />
);
export const IconPlus = (p: IconProps) => <Icon {...p} d="M8 3v10M3 8h10" />;
export const IconSearch = (p: IconProps) => (
  <Icon {...p} d="M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.6 10.6L14 14" />
);
export const IconClose = (p: IconProps) => <Icon {...p} d="M4 4l8 8M12 4l-8 8" />;
export const IconSun = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 10.8a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6zM8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.9.9M11.7 11.7l.9.9M3.4 12.6l.9-.9M11.7 4.3l.9-.9"
  />
);
export const IconMoon = (p: IconProps) => (
  <Icon {...p} d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />
);
export const IconRepeat = (p: IconProps) => (
  <Icon
    {...p}
    d="M3 7V6a2 2 0 0 1 2-2h7.5M10.5 2l2 2-2 2M13 9v1a2 2 0 0 1-2 2H3.5M5.5 14l-2-2 2-2"
  />
);
export const IconCalendar = (p: IconProps) => (
  <Icon {...p} d="M3 4.5h10v8.5H3zM3 7h10M5.5 2.5v2M10.5 2.5v2" />
);
export const IconComment = (p: IconProps) => <Icon {...p} d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" />;
export const IconSubtasks = (p: IconProps) => (
  <Icon {...p} d="M4 3v7.5h3M4 6.5h3M9 5h4.5M9 10.5h4.5" />
);
export const IconBoard = (p: IconProps) => (
  <Icon {...p} d="M2.5 3h3v10h-3zM6.5 3h3v6.5h-3zM10.5 3h3v8h-3z" />
);
export const IconList = (p: IconProps) => <Icon {...p} d="M2.5 4h11M2.5 8h11M2.5 12h11" />;
export const IconSettings = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 1.8v1.6M8 12.6v1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M1.8 8h1.6M12.6 8h1.6M3.6 12.4l1.1-1.1M11.3 4.7l1.1-1.1"
  />
);
export const IconChevron = (p: IconProps) => <Icon {...p} d="M6 4l4 4-4 4" />;
export const IconChevronLeft = (p: IconProps) => <Icon {...p} d="M10 4L6 8l4 4" />;
export const IconSync = (p: IconProps) => (
  <Icon {...p} d="M13 8a5 5 0 1 1-1.46-3.54M13 2.5v2.5h-2.5" />
);
export const IconBack = (p: IconProps) => <Icon {...p} d="M10 3.5L5.5 8l4.5 4.5" />;
export const IconTag = (p: IconProps) => (
  <Icon {...p} d="M2.5 2.5h5.3l6 6-5.3 5.3-6-6zM5.3 5.3h.01" />
);
export const IconTrash = (p: IconProps) => (
  <Icon {...p} d="M3 4.5h10M6.5 4.5V3h3v1.5M4.3 4.5l.6 8.5h6.2l.6-8.5" />
);
/** Download: export. */
export const IconExport = (p: IconProps) => (
  <Icon {...p} d="M8 2.5V10M4.8 7L8 10.2 11.2 7M3 13h10" />
);
export const IconSignOut = (p: IconProps) => (
  <Icon {...p} d="M6.5 3H3v10h3.5M10 5l3 3-3 3M13 8H6.5" />
);
export const IconFlag = (p: IconProps) => <Icon {...p} d="M3.5 14V2.5M3.5 3h8l-1.5 3 1.5 3h-8" />;
export const IconPencil = (p: IconProps) => (
  <Icon {...p} d="M10.5 3l2.5 2.5L6 12.5H3.5V10zM9 4.5L11.5 7" />
);
export const IconCheck = (p: IconProps) => <Icon {...p} d="M3.5 8.5l3 3 6-7" />;

/** A funnel: raw captures that still need shaping into tasks. */
export const IconTriage = (p: IconProps) => <Icon {...p} d="M2.5 3.5h11l-4 5v4.5l-3 1v-5.5z" />;
/** A habit: a routine that builds a streak. */
export const IconFlame = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 14c2.4 0 4.2-1.7 4.2-4 0-1.8-1-3-2-4.2-.3 1-.8 1.6-1.5 2C8.9 6 8.3 3.8 6.6 2.5c.1 1.8-.7 3-1.6 4.1-.7.9-1.2 2-1.2 3.4 0 2.3 1.8 4 4.2 4z"
  />
);
/** An appointment: a fixed time on a calendar page. */
export const IconAppointment = (p: IconProps) => (
  <Icon {...p} d="M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3M6 10.2l1.4 1.3L10 9" />
);
/** A deadline: the last day an item can be done. */
export const IconDeadline = (p: IconProps) => (
  <Icon {...p} d="M4 14V2.5M4 3.2h8.2l-2 2.7 2 2.7H4" />
);
/** Where an appointment is. */
export const IconPin = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 14s4.5-4.2 4.5-7.6a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14zM8 8.1a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z"
  />
);
/** Who an appointment is with. */
export const IconPeople = (p: IconProps) => (
  <Icon
    {...p}
    d="M6 7.4a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4zM2 13.5c.4-2.2 2-3.6 4-3.6s3.6 1.4 4 3.6M10.6 7.2a2 2 0 1 0-.4-3.9M11.4 9.9c1.3.4 2.3 1.6 2.6 3.6"
  />
);
export const IconReview = (p: IconProps) => (
  <Icon {...p} d="M2.5 4h8M2.5 8h4.5M2.5 12h4.5M9.5 10.2l1.7 1.7 3-3.4" />
);
export const IconMic = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 10.5A2.5 2.5 0 0 0 10.5 8V4.5a2.5 2.5 0 0 0-5 0V8A2.5 2.5 0 0 0 8 10.5zM3.8 7.8a4.2 4.2 0 0 0 8.4 0M8 12v2"
  />
);
export const IconImage = (p: IconProps) => (
  <Icon {...p} d="M2.5 3.5h11v9h-11zM5.5 7a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM13.5 10l-3-3-5.5 5.5" />
);
export const IconSend = (p: IconProps) => <Icon {...p} d="M8 13V3.5M4 7.5l4-4 4 4" />;
export const IconUndo = (p: IconProps) => (
  <Icon {...p} d="M5.5 3L3 5.5 5.5 8M3 5.5h6.5a3.5 3.5 0 0 1 0 7H6" />
);
/** Show or hide the agent column. */
/** Earlier conversations: a clock with a hand turned back. */
export const IconHistory = (p: IconProps) => (
  <Icon {...p} d="M2.8 8a5.2 5.2 0 1 0 1.6-3.7M2.5 2.5v2.3h2.3M8 5.2V8l1.9 1.2" />
);
export const IconArchive = (p: IconProps) => (
  <Icon {...p} d="M2.5 3.5h11v2.5h-11zM3.5 6v6.5h9V6M6.5 8.5h3" />
);
/** Fill the window, and return to the side. */
export const IconExpand = (p: IconProps) => (
  <Icon {...p} d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" />
);
export const IconShrink = (p: IconProps) => (
  <Icon {...p} d="M13 7H9V3M9 7l4.5-4.5M3 9h4v4M7 9l-4.5 4.5" />
);
export const IconColumns = (p: IconProps) => <Icon {...p} d="M2.5 3.5h11v9h-11zM7 3.5v9" />;
/** A person: assignee. */
export const IconAssign = (p: IconProps) => (
  <Icon
    {...p}
    d="M8 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"
  />
);
export const IconArrowRight = (p: IconProps) => <Icon {...p} d="M3 8h10M9.5 4.5L13 8l-3.5 3.5" />;

/**
 * The Slate mark: your line in chalk, with the agent's marigold caret after it.
 * public/favicon.svg and the app icons draw the same shapes in fixed colors.
 */
export function Mark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className="shrink-0" aria-hidden>
      <rect width="32" height="32" rx="7.5" className="fill-slate" />
      <rect x="6.5" y="14.5" width="12" height="3" rx="1.5" className="fill-chalk" />
      <rect x="20.5" y="8.5" width="5" height="15" rx="1.2" className="fill-accent" />
    </svg>
  );
}

export function Dot({ color, size = 8 }: { color: string; size?: number }) {
  return (
    <span
      className="inline-block shrink-0 rounded-full"
      style={{ width: size, height: size, background: color }}
      aria-hidden
    />
  );
}

export function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}
