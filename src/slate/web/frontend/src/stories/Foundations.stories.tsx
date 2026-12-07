import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { TYPE_ICONS, TypeGlyph } from "../components/ItemType";
import { Mark, PRIORITIES, PriorityIcon, STATUSES, StatusIcon } from "../components/icons";
import { useTheme } from "../stores/theme";

/** The design tokens (src/index.css and tailwind.config.ts) and the rules for using them. */
const meta: Meta = { title: "Foundations" };
export default meta;
type Story = StoryObj;

function hex(name: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
  const parts = raw.split(/\s+/).map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return raw;
  return `#${parts.map((n) => n.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

function Swatch({ name, use }: { name: string; use: string }) {
  // Re-read the value when the theme changes.
  useTheme((s) => s.theme);
  return (
    <div className="flex items-center gap-3">
      <span
        className="h-10 w-10 shrink-0 rounded-md"
        style={{
          background: `rgb(var(--${name}))`,
          boxShadow: "inset 0 0 0 1px rgb(var(--ink) / 0.1)",
        }}
      />
      <span className="min-w-0">
        <span className="block text-ui font-medium text-ink">
          {name} <span className="font-normal text-ink3">{hex(name)}</span>
        </span>
        <span className="block text-meta text-ink3">{use}</span>
      </span>
    </div>
  );
}

function Section({
  title,
  note,
  children,
}: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-line py-7 first:border-t-0 first:pt-0">
      <h2 className="text-title font-semibold tracking-[-0.01em]">{title}</h2>
      {note && (
        <p className="mt-1 max-w-[70ch] font-serif text-body leading-[22px] text-ink2">{note}</p>
      )}
      <div className="mt-5">{children}</div>
    </section>
  );
}

const grid = "grid gap-x-8 gap-y-4 sm:grid-cols-2 lg:grid-cols-3";

function ColorSheet() {
  return (
    <div className="max-w-[1040px]">
      <Section
        title="Ink is your hand"
        note="Text, the keyboard cursor, and primary buttons are ink. Anything you do by hand looks like ink on stone."
      >
        <div className={grid}>
          <Swatch name="ink" use="Text, primary buttons, the cursor bar" />
          <Swatch name="ink2" use="Secondary text, icons" />
          <Swatch name="ink3" use="Meta text, placeholders. 4.5:1 on panel" />
        </div>
      </Section>
      <Section
        title="Marigold is the agent's hand"
        note="Marigold marks what an agent parsed, wrote, or proposes, and the buttons that accept its work. Nothing else is marigold, so one glance tells you what was not you."
      >
        <div className={grid}>
          <Swatch name="accent" use="The caret, proposed values, Apply" />
          <Swatch name="accent-ink" use="Marigold as text on light surfaces" />
          <Swatch name="on-accent" use="Text on marigold" />
        </div>
      </Section>
      <Section
        title="The slate"
        note="The capture box is a piece of slate: dark in both themes, written on in chalk. It is the one loud surface in the app."
      >
        <div className={grid}>
          <Swatch name="slate" use="The capture box, the mark" />
          <Swatch name="slate-line" use="Its edges and chips" />
          <Swatch name="chalk" use="Text on slate" />
          <Swatch name="chalk2" use="Hints on slate" />
        </div>
      </Section>
      <Section title="Surfaces">
        <div className={grid}>
          <Swatch name="bg" use="The desk: navigation, the agent column" />
          <Swatch name="panel" use="Side panels, rows, cards" />
          <Swatch name="raise" use="Menus, dialogs, toasts" />
          <Swatch name="hover" use="Pointer over a row or button" />
          <Swatch name="select" use="The open row, the current view" />
          <Swatch name="line" use="Hairlines between rows" />
          <Swatch name="line2" use="Field and button edges" />
        </div>
      </Section>
      <Section
        title="Meaning"
        note="Used small and only for what they name. Type colors come from this set too."
      >
        <div className={grid}>
          <Swatch name="done" use="Completed, applied, progress" />
          <Swatch name="red" use="Overdue, urgent, delete" />
          <Swatch name="blue" use="In progress, notes" />
          <Swatch name="amber" use="Warnings" />
          <Swatch name="teal" use="Type color" />
          <Swatch name="plum" use="Type color" />
        </div>
      </Section>
    </div>
  );
}

export const Color: Story = { render: () => <ColorSheet /> };
export const ColorDark: Story = { ...Color, globals: { theme: "dark" } };

const SCALE: [string, string, string][] = [
  ["display", "34 / 40, serif", "Monday, December 7"],
  ["heading", "22 / 28", "Pick backsplash tile"],
  ["title", "17 / 24", "Today, and the text you type on the slate"],
  ["prose", "16.5 / 26, serif", "The library is next to the tile shop, so that fits Saturday."],
  ["body", "15 / 22", "Your message to Slate, and rows on a phone"],
  ["ui", "13.5 / 20", "Rows, buttons, menus, and fields"],
  ["meta", "12 / 16", "SLT-128, Tomorrow 2:30pm, 4 waiting"],
  ["micro", "11 / 16", "Key caps and badges"],
];

// Spelled out so Tailwind sees each class.
const SIZE: Record<string, string> = {
  display: "text-display",
  heading: "text-heading",
  title: "text-title",
  prose: "text-prose",
  body: "text-body",
  ui: "text-ui",
  meta: "text-meta",
  micro: "text-micro",
};

function TypeSheet() {
  return (
    <div className="max-w-[1040px]">
      <Section
        title="Two voices"
        note="Hanken Grotesk is for things you operate: rows, controls, labels. Newsreader is for things you read: what the agent says, notes, descriptions, and your How I work document. If it is prose, it is serif."
      >
        <div className="grid gap-8 sm:grid-cols-2">
          <div>
            <div className="text-[44px] leading-[52px] tracking-[-0.02em]">Hanken Grotesk</div>
            <div className="mt-2 text-body text-ink2">
              Return library books, 1:1 with Priya at 2:30pm, SLT-128
            </div>
            <div className="mt-1 text-meta text-ink3">
              400, 500, 600. Figures are tabular everywhere.
            </div>
          </div>
          <div>
            <div className="font-serif text-[44px] leading-[52px] tracking-[-0.015em]">
              Newsreader
            </div>
            <div className="mt-2 font-serif text-prose text-ink2">
              Two things are overdue. <i>Nothing else needs you today.</i>
            </div>
            <div className="mt-1 text-meta text-ink3">
              400 and 600, optical sizing on. Up to 62 characters a line.
            </div>
          </div>
        </div>
      </Section>
      <Section
        title="Scale"
        note="One scale for both themes. Sizes are in pixels with fixed line heights, so rows keep their height."
      >
        <div>
          {SCALE.map(([name, spec, sample]) => (
            <div key={name} className="flex items-baseline gap-6 border-b border-line/70 py-2.5">
              <span className="w-16 shrink-0 text-ui font-medium">{name}</span>
              <span className="w-32 shrink-0 text-meta text-ink3">{spec}</span>
              <span
                className={`${SIZE[name]} min-w-0 truncate ${spec.includes("serif") ? "font-serif" : ""}`}
              >
                {sample}
              </span>
            </div>
          ))}
        </div>
      </Section>
      <Section
        title="Space and shape"
        note="A 4px grid. Heights are fixed so nothing moves while data loads."
      >
        <div className="flex flex-wrap items-end gap-8 text-meta text-ink3">
          {[
            ["row", 36, "List row"],
            ["bar", 48, "Panel bar, slate toolbar"],
            ["gutter", 20, "Panel padding"],
          ].map(([name, px, use]) => (
            <div key={name}>
              <div className="w-28 rounded bg-ink/10" style={{ height: px as number }} />
              <div className="mt-1.5 text-ui font-medium text-ink">
                {name} <span className="font-normal text-ink3">{px}px</span>
              </div>
              {use}
            </div>
          ))}
          {[
            ["rounded", 5, "Chips, keys"],
            ["rounded-md", 7, "Buttons, fields"],
            ["rounded-lg", 10, "Cards"],
            ["rounded-xl", 12, "Menus, dialogs"],
            ["rounded-2xl", 16, "The slate"],
          ].map(([name, px, use]) => (
            <div key={name}>
              <div
                className="h-12 w-20 border border-line2 bg-panel"
                style={{ borderRadius: px as number }}
              />
              <div className="mt-1.5 text-ui font-medium text-ink">{px}px</div>
              {use}
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

export const Type: Story = { render: () => <TypeSheet /> };
export const TypeDark: Story = { ...Type, globals: { theme: "dark" } };

function ControlSheet() {
  const [mode, setMode] = useState("Propose");
  return (
    <div className="max-w-[1040px]">
      <Section
        title="Buttons"
        note="Ink for what you do. Marigold only where the button accepts an agent's work."
      >
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-primary">
            Create type
          </button>
          <button type="button" className="btn">
            Dismiss
          </button>
          <button type="button" className="btn-agent">
            Apply
          </button>
          <button type="button" className="btn-danger">
            Delete
          </button>
          <button type="button" className="btn-ghost">
            Undo
          </button>
          <button type="button" className="btn btn-sm">
            Keep both <kbd className="kbd">X</kbd>
          </button>
          <button type="button" className="btn-agent btn-sm">
            Merge
          </button>
          <button type="button" className="btn" disabled>
            Disabled
          </button>
        </div>
      </Section>
      <Section title="Controls">
        <div className="flex flex-wrap items-center gap-6">
          <div className="seg" role="group" aria-label="Mode">
            {["Propose", "Auto-apply", "Autonomous"].map((m) => (
              <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
                {m}
              </button>
            ))}
          </div>
          <input
            className="field max-w-[220px]"
            defaultValue="America/New York"
            aria-label="Example field"
          />
          <span className="flex gap-1">
            <kbd className="kbd">G</kbd>
            <kbd className="kbd">T</kbd>
          </span>
          <span className="chip">errand</span>
          <span className="flex items-center gap-2 text-ui text-ink2">
            <span className="caret" /> at rest
          </span>
          <span className="flex items-center gap-2 text-ui text-ink2">
            <span className="caret caret-live" /> working
          </span>
          <Mark size={28} />
        </div>
      </Section>
      <Section title="Status, priority, and type icons">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-4">
          <span className="flex gap-3">
            {STATUSES.map((s) => (
              <StatusIcon key={s.value} status={s.value} size={16} />
            ))}
          </span>
          <span className="flex gap-3">
            {PRIORITIES.map((p) => (
              <PriorityIcon key={p.value} priority={p.value} size={16} />
            ))}
          </span>
          <span className="flex gap-2.5 text-ink2">
            {TYPE_ICONS.map((i) => (
              <TypeGlyph key={i} icon={i} size={16} />
            ))}
          </span>
        </div>
      </Section>
      <Section
        title="Loading"
        note="A placeholder is the same box the content will fill. No spinners for anything you did yourself: your change shows at once and the write follows."
      >
        <div className="max-w-[420px] rounded-lg border border-line bg-panel">
          {[168, 232, 124].map((w) => (
            <div
              key={w}
              className="flex h-row items-center gap-2.5 border-b border-line/70 px-5 last:border-b-0"
            >
              <span className="skel h-3.5 w-3.5 rounded-full" />
              <span className="skel h-3" style={{ width: w }} />
              <span className="flex-1" />
              <span className="skel h-3 w-12" />
            </div>
          ))}
        </div>
      </Section>
    </div>
  );
}

export const Controls: Story = { render: () => <ControlSheet /> };
export const ControlsDark: Story = { ...Controls, globals: { theme: "dark" } };

function MotionSheet() {
  const [n, setN] = useState(0);
  const [done, setDone] = useState(false);
  return (
    <div className="max-w-[1040px]">
      <Section
        title="Motion answers the hand"
        note="Three durations and one curve. Nothing animates on its own except the agent's caret while it works, and the voice meter while you record. Hover has no transition at all: the color is simply there. Reduced motion turns all of it off."
      >
        <div className="grid gap-6 sm:grid-cols-3">
          <div>
            <div className="text-ui font-semibold">press, 80ms</div>
            <p className="mt-0.5 text-meta text-ink3">
              Buttons move half a pixel on press. Color changes are instant.
            </p>
            <button type="button" className="btn mt-3">
              Press me
            </button>
          </div>
          <div>
            <div className="text-ui font-semibold">quick, 140ms</div>
            <p className="mt-0.5 text-meta text-ink3">
              Menus, toasts, and dialogs rise 3px. The check draws itself when you complete an item.
            </p>
            <div className="mt-3 flex items-center gap-3">
              <button type="button" className="btn" onClick={() => setN(n + 1)}>
                Open
              </button>
              <span key={n} className="popover anim-rise px-3 py-1.5 text-ui">
                Completed SLT-1
              </span>
              <button type="button" aria-label="Toggle done" onClick={() => setDone(!done)}>
                <StatusIcon key={String(done)} status={done ? "done" : "todo"} size={18} />
              </button>
            </div>
          </div>
          <div>
            <div className="text-ui font-semibold">pane, 200ms</div>
            <p className="mt-0.5 text-meta text-ink3">
              A side panel slides in 10px when it opens. Switching between panels is instant.
            </p>
            <div className="mt-3 h-16 overflow-hidden rounded-md border border-line">
              <div
                key={n}
                className="anim-pane ml-auto h-full w-1/2 border-l border-line bg-panel"
              />
            </div>
          </div>
        </div>
      </Section>
      <Section title="What snappy means here">
        <ul className="md md-sm max-w-[70ch]">
          <li>
            Completing, editing, applying, and dismissing change the screen in the same frame. The
            write follows, and a failure puts things back with a message.
          </li>
          <li>
            Every agent change, and every answer you give one, comes with an undo instead of a
            confirmation.
          </li>
          <li>
            The slate, panel bars, and rows have fixed heights. Lists hold their place with
            placeholder rows until data lands.
          </li>
          <li>Side panels read from data the navigation already fetched, so they open full.</li>
          <li>A reply streams beside your lists. Nothing you do by hand waits for the agent.</li>
        </ul>
      </Section>
    </div>
  );
}

export const Motion: Story = { render: () => <MotionSheet /> };
