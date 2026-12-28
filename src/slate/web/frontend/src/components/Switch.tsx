/** An on/off switch, 44px tall on touch. */
export function Switch({
  on,
  onChange,
  label,
  disabled,
}: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="flex h-11 w-11 shrink-0 items-center justify-center disabled:opacity-50 desk:h-6"
    >
      <span
        className={`relative h-5 w-9 rounded-full transition-colors duration-quick ease-snap ${
          on ? "bg-ink" : "bg-line2"
        }`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-raise shadow-sm transition-transform duration-quick ease-snap ${
            on ? "translate-x-4" : ""
          }`}
        />
      </span>
    </button>
  );
}
