// Item types: task, note, and habit ship with Slate; the owner adds more (practice).
// A type has a name, a color, a description that tells the agent what belongs in it, and
// whether it is actionable. Non-actionable types (notes) have no status or due date.

import type { ItemTypeOut } from "../lib/api";

export type ItemType = ItemTypeOut;

/** Colors offered for a new type. Stored as #rrggbb, so they read in both themes. */
export const TYPE_COLORS = [
  "#2f6fde",
  "#b7791f",
  "#1f7880",
  "#2e7d5b",
  "#b05d0e",
  "#b8324a",
  "#7a4bb0",
  "#6b7280",
] as const;

const GLYPHS = {
  check: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM5.5 8.2l1.8 1.8 3.3-3.7",
  note: "M4 2.5h5.5L12 5v8.5H4zM9.5 2.5V5H12M6 8h4M6 10.5h2.5",
  loop: "M3 7V6a2 2 0 0 1 2-2h7.5M10.5 2l2 2-2 2M13 9v1a2 2 0 0 1-2 2H3.5M5.5 14l-2-2 2-2",
  flame:
    "M8 14c2.4 0 4.2-1.7 4.2-4 0-1.8-1-3-2-4.2-.3 1-.8 1.6-1.5 2C8.9 6 8.3 3.8 6.6 2.5c.1 1.8-.7 3-1.6 4.1-.7.9-1.2 2-1.2 3.4 0 2.3 1.8 4 4.2 4z",
  target:
    "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 10.6a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2zM8 8h.01",
  music:
    "M6 12V4l6.5-1.5V10.5M6 12a1.75 1.75 0 1 1-3.5 0A1.75 1.75 0 0 1 6 12zM12.5 10.5a1.75 1.75 0 1 1-3.5 0 1.75 1.75 0 0 1 3.5 0z",
  book: "M2.5 3.5h4A1.5 1.5 0 0 1 8 5a1.5 1.5 0 0 1 1.5-1.5h4v9h-4A1.5 1.5 0 0 0 8 14a1.5 1.5 0 0 0-1.5-1.5h-4zM8 5v9",
  bulb: "M6.2 11.5h3.6M6.8 13.5h2.4M8 2.5a4 4 0 0 0-2.4 7.2c.4.3.6.8.6 1.3v.5h3.6V11c0-.5.2-1 .6-1.3A4 4 0 0 0 8 2.5z",
  star: "M8 2.5l1.7 3.5 3.8.5-2.8 2.7.7 3.8L8 11.2 4.6 13l.7-3.8L2.5 6.5l3.8-.5z",
  heart:
    "M8 13.2S2.8 10.2 2.8 6.5A2.7 2.7 0 0 1 8 5.3a2.7 2.7 0 0 1 5.2 1.2c0 3.7-5.2 6.7-5.2 6.7z",
  bag: "M3.8 5.5h8.4l-.6 8H4.4zM6 5.5v-1a2 2 0 0 1 4 0v1",
  pen: "M3 13l.6-2.8 7-7 2.2 2.2-7 7zM9.5 4.3l2.2 2.2",
  dumbbell: "M2.5 6v4M4.5 4.5v7M11.5 4.5v7M13.5 6v4M4.5 8h7",
  bookmark: "M4.5 2.5h7v11L8 11l-3.5 2.5z",
  clock: "M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM8 4.8V8l2.2 1.3",
  flag: "M3.5 14V2.5M3.5 3h8L10 6l1.5 3h-8",
} as const;

export type TypeIconName = keyof typeof GLYPHS;
export const TYPE_ICONS = Object.keys(GLYPHS) as TypeIconName[];

const BY_KEY: Record<string, TypeIconName> = {
  task: "check",
  note: "note",
  habit: "flame",
  practice: "music",
  idea: "bulb",
  reading: "book",
  goal: "target",
  errand: "bag",
  workout: "dumbbell",
  bookmark: "bookmark",
};
const SPARE: TypeIconName[] = ["star", "heart", "pen", "flag", "clock", "loop", "bookmark"];

/** The glyph for a type: known keys get their own, others a stable pick from the rest. */
export function typeIcon(type: Pick<ItemType, "key">): TypeIconName {
  const known = BY_KEY[type.key];
  if (known) return known;
  let h = 0;
  for (const c of type.key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return SPARE[h % SPARE.length];
}

/** Task and note ship with every workspace; they can be edited but not deleted. */
export const isBuiltin = (type: Pick<ItemType, "key">) =>
  type.key === "task" || type.key === "note";

/** How lists of a type are titled: Habits, Notes. */
export function plural(type: Pick<ItemType, "name">): string {
  const n = type.name.trim();
  if (!n) return "Items";
  if (/(s|x|ch|sh)$/i.test(n)) return `${n}es`;
  if (/[^aeiou]y$/i.test(n)) return `${n.slice(0, -1)}ies`;
  if (/practice$/i.test(n)) return n;
  return `${n}s`;
}

export function TypeGlyph({
  icon,
  size = 14,
  className = "",
}: { icon: TypeIconName; size?: number; className?: string }) {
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
      <path d={GLYPHS[icon]} />
    </svg>
  );
}

/** The type's icon in its color, for the leading slot of a row. */
export function TypeIcon({ type, size = 14 }: { type: ItemType; size?: number }) {
  return (
    <span className="inline-flex" style={{ color: type.color }} title={type.name}>
      <TypeGlyph icon={typeIcon(type)} size={size} />
    </span>
  );
}

/** A quiet mark on rows of user-defined types: the icon, and the name when there is room. */
export function TypeMark({ type, label = true }: { type: ItemType; label?: boolean }) {
  return (
    <span
      className="inline-flex items-center gap-1 whitespace-nowrap text-meta"
      style={{ color: type.color }}
      title={label ? undefined : type.name}
    >
      <TypeGlyph icon={typeIcon(type)} size={12} />
      {label && type.name.toLowerCase()}
    </span>
  );
}

/** The type's icon on a tinted tile, for navigation and settings. */
export function TypeTile({
  type,
  size = 22,
}: { type: Pick<ItemType, "key" | "color">; size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-md"
      style={{
        width: size,
        height: size,
        color: type.color,
        background: `${type.color}24`,
      }}
    >
      <TypeGlyph icon={typeIcon(type)} size={Math.round(size * 0.62)} />
    </span>
  );
}
