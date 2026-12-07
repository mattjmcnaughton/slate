import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconClose, IconImage, IconMic, IconSend } from "../../components/icons";
import { formatDue, formatTime } from "../../lib/dates";
import { keyLabels } from "../../lib/keys";
import { useLookups, useParse, useQuickAdd, useToday } from "../../lib/queries";
import { buildSpans } from "../../lib/tokens";
import { useUI } from "../../stores/ui";
import { useDesk } from "./desk";
import { AGENT_MODES } from "./model";
import { useGo } from "./nav";

type Image = { name: string; hue: number; url?: string };

/** What the shell's keys reach in the capture box: C focuses it, R starts a voice memo. */
export const composer = {
  focus: () => {},
  record: () => {},
  fill: (_text: string) => {},
};

const WAVE = [5, 9, 14, 8, 17, 11, 6, 13, 18, 10, 7, 15, 12, 6, 16, 9, 13, 7, 11, 17, 8, 14, 6, 10];
const MOCK_IMAGES: Image[] = [
  { name: "tile-quote.png", hue: 205 },
  { name: "whiteboard.jpg", hue: 40 },
];
const CANNED =
  "This prototype has no model behind it, so nothing changed. In the app the reply streams here, and you can keep editing by hand while it does.";

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function SlateKeys({ keys }: { keys: string }) {
  return (
    <span className="inline-flex gap-0.5">
      {keyLabels(keys).map((k) => (
        <kbd
          key={k}
          className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded bg-chalk/10 px-1 font-sans text-micro font-medium text-chalk2"
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

/** A pasted image. Stories have no file, so they draw a stand-in the size of the real thumbnail. */
function Thumb({ image, onRemove }: { image: Image; onRemove: () => void }) {
  return (
    <span className="group relative block h-12 w-16 overflow-hidden rounded-md border border-slate-line">
      {image.url ? (
        <img src={image.url} alt={image.name} className="h-full w-full object-cover" />
      ) : (
        <span
          className="flex h-full w-full flex-col gap-1 p-1.5"
          style={{ background: `hsl(${image.hue} 28% 86%)` }}
          title={image.name}
        >
          <span className="h-1 w-8 rounded-full bg-black/35" />
          <span className="h-1 w-11 rounded-full bg-black/20" />
          <span className="h-1 w-6 rounded-full bg-black/20" />
          <span className="h-1 w-9 rounded-full bg-black/20" />
        </span>
      )}
      <button
        type="button"
        aria-label={`Remove ${image.name}`}
        onClick={onRemove}
        className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-slate/80 text-chalk"
      >
        <IconClose size={10} />
      </button>
    </span>
  );
}

/**
 * The slate: one box to capture or ask. It is dark in both themes and written on in chalk.
 * Words the parser understands turn marigold as you type, before anything is sent.
 * Its height is fixed across idle, typing, and recording, so nothing around it moves.
 */
export function Composer({ autoFocus }: { autoFocus?: boolean }) {
  const initial = useDesk((s) => s.params.composer);
  const chatMode = useDesk((s) => s.chatMode);
  const go = useGo();
  const [text, setText] = useState(initial?.text ?? "");
  const [recording, setRecording] = useState(Boolean(initial?.recording));
  const [seconds, setSeconds] = useState(initial?.recording ? 6 : 0);
  const [images, setImages] = useState<Image[]>(MOCK_IMAGES.slice(0, initial?.images ?? 0));
  const input = useRef<HTMLTextAreaElement>(null);
  const lookups = useLookups();
  const today = useToday();
  const quickAdd = useQuickAdd();
  const parsed = useParse(text).data;
  const data = text.trim() ? parsed : undefined;
  const spans = buildSpans(text, data?.tokens ?? []);

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(52, el.scrollHeight))}px`;
  });

  useEffect(() => {
    if (!recording) return;
    const t = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [recording]);

  useEffect(() => {
    composer.focus = () => input.current?.focus();
    composer.record = () => {
      setSeconds(0);
      setRecording(true);
    };
    composer.fill = (value) => {
      setText(value);
      input.current?.focus();
    };
  }, []);

  /** Stand in for the model: a step, then the reply a few words at a time. */
  const reply = (id: string, steps: string[]) => {
    const words = CANNED.split(" ");
    let at = 0;
    const desk = useDesk.getState();
    window.setTimeout(() => desk.patchExchange(id, { steps }), 250);
    const t = window.setInterval(() => {
      at += 2;
      desk.patchExchange(id, { reply: words.slice(0, at).join(" ") });
      if (at >= words.length) {
        window.clearInterval(t);
        desk.patchExchange(id, { streaming: false });
      }
    }, 70);
  };

  const send = () => {
    const value = text.trim();
    if (!value && images.length === 0) return;
    const id = `live-${Date.now()}`;
    useDesk.getState().pushExchange({
      id,
      owner: { text: value, images: images.length ? images : undefined },
      steps: [],
      reply: "",
      cards: [],
      streaming: true,
    });
    setText("");
    setImages([]);
    reply(id, ["Read Today and the Inbox"]);
  };

  /** Skip the model: file the line exactly as the parser read it. */
  const addAsTyped = () => {
    if (!text.trim() || !data?.title.trim()) return;
    quickAdd.mutate(
      { text, create_missing: false },
      { onSuccess: (task) => useUI.getState().toast({ message: `Added ${task.key}` }) },
    );
    setText("");
  };

  const stop = (keep: boolean) => {
    setRecording(false);
    if (!keep) return;
    const id = `live-${Date.now()}`;
    useDesk.getState().pushExchange({
      id,
      owner: { text: "", voice_seconds: seconds },
      steps: [],
      reply: "",
      cards: [],
      streaming: true,
    });
    reply(id, [`Transcribed ${seconds} seconds`]);
  };

  const addFiles = (files: FileList) => {
    const next = [...files]
      .filter((f) => f.type.startsWith("image/"))
      .map((f) => ({ name: f.name, hue: 0, url: URL.createObjectURL(f) }));
    setImages((xs) => [...xs, ...next].slice(0, 4));
  };

  const project = data?.project_id ? lookups.projects.get(data.project_id) : undefined;
  const chips = data
    ? [
        data.due_date && today
          ? `${formatDue(data.due_date, today)}${data.due_time ? ` ${formatTime(data.due_time)}` : ""}`
          : null,
        data.recurrence?.text,
        project?.name,
        ...data.label_ids.map((id) => lookups.labels.get(id)?.name),
        data.priority ? `P${data.priority}` : null,
      ].filter((c): c is string => Boolean(c))
    : [];
  const mode = AGENT_MODES.find((m) => m.value === chatMode);
  const field = "px-4 pb-1 pt-3.5 text-title whitespace-pre-wrap break-words";

  return (
    <form
      aria-label="Capture or ask"
      className="rounded-2xl bg-slate shadow-float ring-1 ring-slate-line focus-within:ring-chalk2/60"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      {images.length > 0 && !recording && (
        <div className="flex gap-2 px-4 pt-3.5">
          {images.map((im) => (
            <Thumb
              key={im.name}
              image={im}
              onRemove={() => setImages((xs) => xs.filter((x) => x !== im))}
            />
          ))}
        </div>
      )}

      {recording ? (
        <div className="flex h-[66px] items-center gap-4 px-4 pt-2">
          <span className="flex h-6 items-center gap-[3px]" aria-hidden>
            {WAVE.map((h, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed row of bars
                key={i}
                className="anim-wave w-[3px] rounded-full bg-accent"
                style={{ height: h + 4, animationDelay: `${(i % 6) * -150}ms` }}
              />
            ))}
          </span>
          <span className="text-title tabular-nums text-chalk">{clock(seconds)}</span>
          <span className="min-w-0 flex-1 truncate text-ui text-chalk2">
            Listening. The audio is not kept.
          </span>
        </div>
      ) : (
        <div className="relative">
          <div aria-hidden className={`pointer-events-none absolute inset-0 text-chalk ${field}`}>
            {spans.map((s) =>
              s.kind ? (
                <span
                  key={s.start}
                  className="text-accent"
                  style={{ boxShadow: "inset 0 -1.5px 0 rgb(var(--accent) / 0.6)" }}
                >
                  {s.text}
                </span>
              ) : (
                <span key={s.start}>{s.text}</span>
              ),
            )}
          </div>
          <textarea
            ref={input}
            value={text}
            rows={2}
            // biome-ignore lint/a11y/noAutofocus: the home screen opens ready to type
            autoFocus={autoFocus}
            aria-label="Capture a thought or ask Slate"
            placeholder="Capture a thought, or ask about your day"
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                addFiles(e.clipboardData.files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                addAsTyped();
              } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              } else if (e.key === "Escape") {
                e.currentTarget.blur();
              }
            }}
            className={`relative block w-full resize-none bg-transparent text-transparent caret-[rgb(var(--accent))] outline-none placeholder:text-chalk2 ${field}`}
          />
        </div>
      )}

      <div className="flex h-12 items-center gap-1 pl-2.5 pr-2">
        {recording ? (
          <>
            <button
              type="button"
              onClick={() => stop(false)}
              className="h-8 rounded-md px-2.5 text-ui text-chalk2 hover:bg-chalk/10 hover:text-chalk"
            >
              Discard
            </button>
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => stop(true)}
              className="flex h-8 items-center gap-2 rounded-lg bg-accent px-3 text-ui font-semibold text-on-accent"
            >
              <span className="h-2.5 w-2.5 rounded-[2px] bg-on-accent" />
              Stop and send
            </button>
          </>
        ) : (
          <>
            <label
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk"
              title="Attach an image, or paste one"
            >
              <input
                type="file"
                accept="image/*"
                multiple
                className="sr-only"
                aria-label="Attach images"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <IconImage size={17} />
            </label>
            <button
              type="button"
              aria-label="Record a voice memo"
              title="Record a voice memo (R)"
              onClick={() => composer.record()}
              className="flex h-8 w-8 items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk"
            >
              <IconMic size={17} />
            </button>
            <span className="ml-1 flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
              {chips.map((c) => (
                <span
                  key={c}
                  className="whitespace-nowrap rounded border border-slate-line px-1.5 text-meta leading-5 text-chalk"
                >
                  {c}
                </span>
              ))}
            </span>
            {chips.length > 0 && (
              <span className="hidden items-center gap-1.5 whitespace-nowrap pr-2 text-meta text-chalk2 desk:flex">
                <SlateKeys keys="mod+enter" /> add as typed
              </span>
            )}
            <button
              type="button"
              onClick={() => go("/settings/agents")}
              title={mode?.does}
              className="hidden h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-meta text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:flex"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${chatMode === "propose" ? "bg-accent" : "bg-done"}`}
              />
              {mode?.label}
            </button>
            <button
              type="submit"
              aria-label="Send"
              disabled={!text.trim() && images.length === 0}
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-on-accent disabled:bg-chalk/10 disabled:text-chalk2"
            >
              <IconSend size={16} />
            </button>
          </>
        )}
      </div>
    </form>
  );
}
