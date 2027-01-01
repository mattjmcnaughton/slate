import { useState } from "react";
import { useIsPhone } from "../hooks/useMedia";
import type { Area, Project, ProjectPatch, ProjectStatus } from "../lib/api";
import { keyLabels } from "../lib/keys";
import { useLookups, usePatchArea, usePatchProject } from "../lib/queries";
import { IconClose } from "./icons";

/** Colors a new area cycles through. Stored as #rrggbb, so they read in both themes. */
export const AREA_COLORS = [
  "#2f6fde",
  "#b7791f",
  "#1f7880",
  "#2e7d5b",
  "#b05d0e",
  "#b8324a",
  "#7a4bb0",
];

const PROJECT_STATUSES: { value: ProjectStatus; label: string }[] = [
  { value: "planned", label: "Planned" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
  { value: "done", label: "Done" },
  { value: "canceled", label: "Canceled" },
];

/**
 * Every field of a project in one form: name, area, status, deadline, color, and
 * description. Opened from the project's page (or Shift E there). Saves only what changed.
 */
export function ProjectEditor({ project, onClose }: { project: Project; onClose: () => void }) {
  // Archived areas are left out, except the one the project is already in.
  const areas = [...useLookups().areas.values()].filter(
    (a) => !a.archived_at || a.id === project.area_id,
  );
  const patchProject = usePatchProject();
  const [name, setName] = useState(project.name);
  const [areaId, setAreaId] = useState(project.area_id ?? "");
  const [status, setStatus] = useState(project.status);
  const [deadline, setDeadline] = useState(project.target_date ?? "");
  const [color, setColor] = useState(project.color);
  const [description, setDescription] = useState(project.description);
  const areaColor = areas.find((a) => a.id === areaId)?.color ?? "rgb(var(--ink3))";
  const save = () => {
    const next: ProjectPatch = {
      name: name.trim(),
      area_id: areaId || null,
      status,
      // A date box holds partial years such as 0202 while typing; keep only real dates.
      target_date: deadline >= "2000-01-01" ? deadline : null,
      color,
      description: description.trim(),
    };
    const patch = changed(project, next);
    if (Object.keys(patch).length) patchProject.mutate({ id: project.id, patch });
    onClose();
  };
  return (
    <EditorDialog title="Edit project" ready={name.trim() !== ""} onSave={save} onClose={onClose}>
      <NameField value={name} onChange={setName} label="Project name" />
      <div className="grid grid-cols-2 gap-3">
        <Labeled label="Area">
          <select
            value={areaId}
            onChange={(e) => setAreaId(e.target.value)}
            className="field h-10 desk:h-8"
          >
            <option value="">No area</option>
            {areas.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </Labeled>
        <Labeled label="Status">
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as ProjectStatus)}
            className="field h-10 desk:h-8"
          >
            {PROJECT_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </Labeled>
      </div>
      <Labeled label="Deadline">
        <input
          type="date"
          value={deadline}
          onChange={(e) => setDeadline(e.target.value)}
          title="The day this project should be done by. Shows on Today and Upcoming."
          className={`field h-10 desk:h-8 ${deadline ? "" : "text-ink3"}`}
        />
      </Labeled>
      <ColorField
        value={color}
        onChange={setColor}
        inherit={{ color: areaColor, label: areaId ? "Area's color" : "No color" }}
      />
      <DescriptionBox
        value={description}
        onChange={setDescription}
        placeholder="What this project is for and what belongs in it"
      />
    </EditorDialog>
  );
}

/** Every field of an area: name, color, and description. */
export function AreaEditor({ area, onClose }: { area: Area; onClose: () => void }) {
  const patchArea = usePatchArea();
  const [name, setName] = useState(area.name);
  const [color, setColor] = useState(area.color);
  const [description, setDescription] = useState(area.description);
  const save = () => {
    const patch = changed(area, { name: name.trim(), color, description: description.trim() });
    if (Object.keys(patch).length) patchArea.mutate({ id: area.id, patch });
    onClose();
  };
  return (
    <EditorDialog title="Edit area" ready={name.trim() !== ""} onSave={save} onClose={onClose}>
      <NameField value={name} onChange={setName} label="Area name" />
      <ColorField value={color} onChange={(c) => setColor(c ?? area.color)} />
      <DescriptionBox
        value={description}
        onChange={setDescription}
        placeholder="What belongs in this area, such as the house, repairs, and bills"
      />
    </EditorDialog>
  );
}

/** The fields of `next` that differ from `before`. */
function changed<T extends object>(before: T, next: Partial<T>): Partial<T> {
  return Object.fromEntries(
    Object.entries(next).filter(([k, v]) => before[k as keyof T] !== v),
  ) as Partial<T>;
}

/**
 * A centered form over a scrim. Enter in the name or Ctrl/Cmd Enter anywhere saves, Esc
 * or a tap outside cancels. Keys stay inside, so list shortcuts don't fire while it is open.
 */
function EditorDialog({
  title,
  ready,
  onSave,
  onClose,
  children,
}: {
  title: string;
  ready: boolean;
  onSave: () => void;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const phone = useIsPhone();
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim px-4">
      <button
        type="button"
        aria-label="Cancel"
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) onSave();
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (ready) onSave();
          }
        }}
        className="popover anim-rise relative flex max-h-[85dvh] w-full max-w-[480px] flex-col gap-3 overflow-y-auto p-5"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-body font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="icon-btn -mr-1.5">
            <IconClose />
          </button>
        </div>
        {children}
        <div className="mt-1 flex items-center justify-end gap-2">
          {!phone && (
            <span className="mr-auto text-meta text-ink3">
              {keyLabels("mod+enter").join(" ")} to save
            </span>
          )}
          <button type="button" onClick={onClose} className="btn h-10 desk:h-8">
            Cancel
          </button>
          <button type="submit" disabled={!ready} className="btn-primary h-10 desk:h-8">
            Save
          </button>
        </div>
      </form>
    </div>
  );
}

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is the child
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-meta font-medium text-ink3">{label}</span>
      {children}
    </label>
  );
}

function NameField({
  value,
  onChange,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  label: string;
}) {
  return (
    <Labeled label="Name">
      <input
        // biome-ignore lint/a11y/noAutofocus: the form opens to rename
        autoFocus
        aria-label={label}
        value={value}
        maxLength={200}
        onChange={(e) => onChange(e.target.value)}
        className="field h-10 text-body desk:h-9"
      />
    </Labeled>
  );
}

/**
 * Swatches for the area colors, plus any other color already set and a picker for more.
 * `inherit` adds a first swatch meaning no color of its own (projects: the area's).
 */
function ColorField({
  value,
  onChange,
  inherit,
}: {
  value: string | null;
  onChange: (c: string | null) => void;
  inherit?: { color: string; label: string };
}) {
  const own = value && !AREA_COLORS.includes(value.toLowerCase()) ? [value] : [];
  const swatch = (c: string | null, label: string, shown: string) => (
    <button
      key={label}
      type="button"
      role="radio"
      aria-checked={value === c}
      aria-label={label}
      title={label}
      onClick={() => onChange(c)}
      className="flex h-10 w-10 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ink/50 desk:h-8 desk:w-8"
    >
      <span
        className={`block h-6 w-6 rounded-full ${value === c ? "ring-2 ring-ink ring-offset-2 ring-offset-raise" : ""} ${c === null ? "border-2 border-dashed" : ""}`}
        style={c === null ? { borderColor: shown } : { background: shown }}
      />
    </button>
  );
  return (
    <div className="flex flex-col gap-1">
      <span className="text-meta font-medium text-ink3">Color</span>
      <div role="radiogroup" aria-label="Color" className="-ml-1 flex flex-wrap items-center">
        {inherit && swatch(null, inherit.label, inherit.color)}
        {[...AREA_COLORS, ...own].map((c) => swatch(c, c, c))}
        <label
          title="Another color"
          className="ml-1 inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-md px-2 text-meta text-ink3 hover:bg-hover hover:text-ink desk:h-8"
        >
          <input
            type="color"
            aria-label="Another color"
            value={value ?? "#6b7280"}
            onChange={(e) => onChange(e.target.value)}
            className="h-5 w-5 cursor-pointer rounded border-0 bg-transparent p-0"
          />
          Other
        </label>
      </div>
    </div>
  );
}

function DescriptionBox({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Labeled label="Description">
        <textarea
          value={value}
          rows={5}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className="field h-auto resize-y py-2 font-serif text-body leading-[22px]"
        />
      </Labeled>
      <span className="text-meta text-ink3">Markdown. The agents read it to file items.</span>
    </div>
  );
}
