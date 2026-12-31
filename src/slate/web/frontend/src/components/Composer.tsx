import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import { sendOnEnter } from "../lib/composerKeys";
import { formatDue, formatTime } from "../lib/dates";
import { keyLabels } from "../lib/keys";
import { useGo, usePath } from "../lib/nav";
import { useAgentSettings, useLookups, useNeedsKey, useParse, useToday } from "../lib/queries";
import { buildSpans } from "../lib/tokens";
import { agentShowing, showAgent, useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { sendToAgent } from "./Conversation";
import { useAddTyped } from "./QuickAdd";
import { IconClose, IconImage, IconMic, IconSend } from "./icons";

/** What the shell's keys reach in the agent's box: Ctrl J focuses it, R starts a voice memo. */
export const composer = {
  /** A box is on screen: in the agent column, or docked on a phone's list. */
  mounted: false,
  focus: () => {},
  record: () => {},
  fill: (_text: string) => {},
};

/**
 * Hand the agent a request from elsewhere in the app, such as Triage's Suggest: the agent
 * opens with the words in its box. Goes to Settings when the agent cannot answer yet.
 */
export function useAskAgent() {
  const go = useGo();
  const settings = useAgentSettings().data;
  const needsKey = useNeedsKey();
  return (text: string) => {
    if (settings?.enabled === false || needsKey) {
      useUI.getState().toast({
        message: needsKey
          ? "Add your AI key and the agent can do this."
          : "Turn the agent on and it can do this.",
        action: { label: "Settings", run: () => go("/settings/agents") },
      });
      return;
    }
    if (agentShowing() && composer.mounted) {
      composer.fill(text);
      return;
    }
    // The box that opens with the agent starts with the words in it.
    useDesk.setState({ composerSeed: { text } });
    showAgent();
  };
}

/** Where Add files a line: the list on screen, when it is one that holds new items. */
export function useWhere(): string {
  const page = useUI((s) => s.page);
  const lookups = useLookups();
  if (page.projectId) return lookups.projects.get(page.projectId)?.name ?? "this project";
  if (page.areaId) return lookups.areas.get(page.areaId)?.name ?? "this area";
  // Everything new without a home starts in Triage.
  return page.dueToday ? "Today" : "Triage";
}

const WAVE = [5, 9, 14, 8, 17, 11, 6, 13, 18, 10, 7, 15, 12, 6, 16, 9, 13, 7, 11, 17, 8, 14, 6, 10];
/** The server accepts memos up to two minutes. */
const MAX_SECONDS = 120;

type Image = { file: File; url: string };

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function screenName(path: string): string {
  if (path === "/") return "Today";
  if (path.startsWith("/projects/")) return "a project";
  const name = path.replace(/^\//, "").split("/")[0];
  return name ? name[0].toUpperCase() + name.slice(1) : "Today";
}

function SlateKeys({ keys, dark }: { keys: string; dark?: boolean }) {
  return (
    <span className="hidden gap-0.5 desk:inline-flex">
      {keyLabels(keys).map((k) => (
        <kbd
          key={k}
          className={`inline-flex h-[18px] min-w-[18px] items-center justify-center rounded px-1 font-sans text-micro font-medium ${
            dark ? "bg-on-accent/15 text-on-accent" : "bg-chalk/10 text-chalk2"
          }`}
        >
          {k}
        </kbd>
      ))}
    </span>
  );
}

function Thumb({ image, onRemove }: { image: Image; onRemove: () => void }) {
  return (
    <span className="relative block h-12 w-16 overflow-hidden rounded-md border border-slate-line">
      <img src={image.url} alt={image.file.name} className="h-full w-full object-cover" />
      <button
        type="button"
        aria-label={`Remove ${image.file.name}`}
        onClick={onRemove}
        className="absolute right-0 top-0 flex h-6 w-6 items-center justify-center rounded-bl-md bg-slate/80 text-chalk"
      >
        <IconClose size={11} />
      </button>
    </span>
  );
}

/** Record from the microphone; resolves the memo when stopped. */
function useRecorder(onMemo: (audio: Blob) => void) {
  const rec = useRef<MediaRecorder | null>(null);
  const keep = useRef(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);

  useEffect(() => {
    if (!recording) return;
    const t = window.setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [recording]);

  const stop = (send: boolean) => {
    keep.current = send;
    if (rec.current && rec.current.state !== "inactive") rec.current.stop();
    else setRecording(false);
  };

  useEffect(() => {
    if (seconds >= MAX_SECONDS) stop(true);
  });

  const start = async () => {
    if (recording) return;
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      useUI.getState().toast({ tone: "error", message: "This browser cannot record audio." });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      useUI.getState().toast({ tone: "error", message: "Slate needs the microphone to record." });
      return;
    }
    const type = ["audio/webm", "audio/ogg", "audio/mp4"].find((t) =>
      MediaRecorder.isTypeSupported?.(t),
    );
    const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const chunks: Blob[] = [];
    r.ondataavailable = (e) => chunks.push(e.data);
    r.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      setRecording(false);
      if (keep.current && chunks.length) onMemo(new Blob(chunks, { type: r.mimeType }));
    };
    rec.current = r;
    keep.current = false;
    r.start();
    setSeconds(0);
    setRecording(true);
  };

  return { recording, seconds, start, stop, setRecording };
}

/**
 * The slate: the agent's box, dark in both themes and written on in chalk. It always
 * offers two actions. Ask sends the words to the agent. Add files them at once as typed,
 * with no model, and works while a reply is streaming. Enter asks and Ctrl Enter adds;
 * while the agent is off or has no key, Enter adds. Words the parser understands turn
 * marigold as you type.
 *
 * `column` is the agent column and a phone's sheet. `dock` sits above a phone's tabs on
 * every list: one line until there is something to send.
 */
export function Composer({
  variant = "column",
  autoFocus,
  onOpen,
}: {
  variant?: "column" | "dock";
  autoFocus?: boolean;
  /** dock: show the conversation. Asking does it too. */
  onOpen?: () => void;
}) {
  const qc = useQueryClient();
  const seed = useDesk((s) => s.composerSeed);
  const busy = useDesk((s) => (s.live ?? []).some((x) => x.streaming));
  const settings = useAgentSettings().data;
  const go = useGo();
  const path = usePath();
  const where = useWhere();
  const addTyped = useAddTyped();
  const [text, setText] = useState(seed?.text ?? "");
  // A seed is for the box that mounts with it; the next box starts empty.
  useEffect(() => {
    const seeded = useDesk.getState().composerSeed;
    if (seeded?.text) useDesk.setState({ composerSeed: { ...seeded, text: undefined } });
  }, []);
  const [images, setImages] = useState<Image[]>([]);
  const [voice, setVoice] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const lookups = useLookups();
  const today = useToday();
  const parsed = useParse(text).data;
  const data = text.trim() ? parsed : undefined;
  const spans = buildSpans(text, data?.tokens ?? []);
  const needsKey = useNeedsKey();
  // Off, or on without an AI key: there is no one to ask, so Enter adds.
  const agentOn = settings?.enabled !== false && !needsKey;
  const has = text.trim() !== "";
  const dock = variant === "dock";

  const askForKey = (what: string) =>
    useUI.getState().toast({
      message: needsKey ? `Add your AI key to ${what}.` : `Turn the agent on to ${what}.`,
      action: { label: "Settings", run: () => go("/settings/agents") },
    });

  const recorder = useRecorder(async (audio) => {
    setTranscribing(true);
    try {
      const { text: heard } = await api.transcribe(audio);
      setText((t) => (t.trim() ? `${t.trim()} ${heard}` : heard));
      setVoice(true);
      input.current?.focus();
    } catch (err) {
      if (err instanceof ApiError && err.code === "model_key_required") {
        askForKey("use voice memos");
        return;
      }
      useUI.getState().toast({
        tone: "error",
        message:
          err instanceof Error ? `Could not transcribe: ${err.message}` : "Could not transcribe",
      });
    } finally {
      setTranscribing(false);
    }
  });
  const recording = recorder.recording || Boolean(seed?.recording && !recorder.seconds);
  const record = () => (needsKey ? askForKey("use voice memos") : void recorder.start());
  // One line until there is something to send or hear.
  const slim = dock && !has && images.length === 0 && !recording && !transcribing;

  // The tinted copy under the textarea scrolls with it once the text outgrows the box.
  const syncScroll = () => {
    if (mirror.current && input.current) mirror.current.scrollTop = input.current.scrollTop;
  };

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(dock ? 24 : 52, el.scrollHeight))}px`;
    syncScroll();
  });

  useEffect(() => {
    composer.focus = () => input.current?.focus();
    composer.record = record;
    composer.fill = (value) => {
      setText(value);
      input.current?.focus();
    };
  });
  useEffect(() => {
    composer.mounted = true;
    // A box that is gone must not answer for the next one.
    return () => {
      composer.mounted = false;
    };
  }, []);

  /** Skip the model: file the line as the parser read it, into the list on screen. */
  const add = () => {
    if (!has) return;
    if (!addTyped(text, { where })) return;
    setText("");
    setVoice(false);
  };

  const ask = () => {
    if (!has && images.length === 0) return;
    if (!agentOn) {
      askForKey("ask Slate");
      return;
    }
    if (busy) return;
    void sendToAgent(qc, {
      content: text.trim(),
      images: images.map((i) => i.file),
      voice,
      screen: screenName(path),
    });
    setText("");
    setImages([]);
    setVoice(false);
    onOpen?.();
  };
  const [enter, modEnter] = agentOn ? [ask, add] : [add, add];

  const addFiles = (files: FileList | File[]) => {
    if (!agentOn) {
      // Only the agent reads images; without it an attached image would go nowhere.
      askForKey("send images to the agent");
      return;
    }
    const next = [...files]
      .filter((f) => /^image\/(png|jpeg|webp|gif)$/.test(f.type))
      .map((file) => ({ file, url: URL.createObjectURL(file) }));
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
  const field = `whitespace-pre-wrap break-words ${dock ? "text-[16px] leading-6" : "text-title"}`;
  const tool =
    "flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:h-8 desk:w-8";
  const micButton = (
    <button
      type="button"
      aria-label="Record a voice memo"
      title="Record a voice memo (R)"
      disabled={transcribing}
      onClick={record}
      className={tool}
    >
      <IconMic size={17} />
    </button>
  );

  return (
    <form
      aria-label="Ask Slate or add an item"
      className="rounded-2xl bg-slate shadow-float ring-1 ring-slate-line focus-within:ring-chalk2/60"
      onSubmit={(e) => {
        e.preventDefault();
        enter();
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {images.length > 0 && !recording && (
        <div className="flex gap-2 px-4 pt-3.5">
          {images.map((im) => (
            <Thumb
              key={im.url}
              image={im}
              onRemove={() => setImages((xs) => xs.filter((x) => x !== im))}
            />
          ))}
        </div>
      )}

      {recording || transcribing ? (
        <div className="flex h-[66px] items-center gap-4 px-4 pt-2">
          <span className="flex h-6 items-center gap-[3px]" aria-hidden>
            {WAVE.map((h, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed row of bars
                key={i}
                className={`w-[3px] rounded-full bg-accent ${transcribing ? "opacity-40" : "anim-wave"}`}
                style={{ height: h + 4, animationDelay: `${(i % 6) * -150}ms` }}
              />
            ))}
          </span>
          <span className="text-title tabular-nums text-chalk">
            {clock(recorder.seconds || (seed?.recording ? 6 : 0))}
          </span>
          <span className="min-w-0 flex-1 truncate text-ui text-chalk2">
            {transcribing ? "Writing it down…" : "Listening. The audio is not kept."}
          </span>
        </div>
      ) : (
        <div className={`flex items-center ${slim ? "py-1 pl-1 pr-1" : ""}`}>
          {slim && (
            <button
              type="button"
              aria-label="Open the conversation with Slate"
              onClick={onOpen}
              className="flex h-11 w-10 shrink-0 items-center justify-center"
            >
              <span className="caret text-[16px]" />
            </button>
          )}
          <div className={`relative min-w-0 flex-1 ${slim ? "" : "px-4 pb-1 pt-3.5"}`}>
            <div className="relative">
              <div
                ref={mirror}
                aria-hidden
                className={`input-mirror pointer-events-none absolute inset-0 overflow-hidden text-chalk ${field}`}
              >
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
                {/* Holds the empty last line after a trailing newline, as the textarea does. */}
                {"\u200b"}
              </div>
              <textarea
                ref={input}
                value={text}
                rows={dock ? 1 : 2}
                // biome-ignore lint/a11y/noAutofocus: the agent opens ready to type (Ctrl J)
                autoFocus={autoFocus}
                aria-label="Ask Slate, or add an item"
                placeholder={
                  agentOn ? "Ask Slate, or add a thought" : `Add to ${where}: Call Sam fri`
                }
                spellCheck={false}
                onScroll={syncScroll}
                onChange={(e) => {
                  setText(e.target.value);
                  if (!e.target.value.trim()) setVoice(false);
                }}
                onPaste={(e) => {
                  if (e.clipboardData.files.length) {
                    e.preventDefault();
                    addFiles(e.clipboardData.files);
                  }
                }}
                onKeyDown={(e) => {
                  // Ctrl or Cmd Enter is the other action; otherwise the shared composer keys.
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    modEnter();
                  } else if (e.key === "Escape") {
                    e.currentTarget.blur();
                  } else {
                    sendOnEnter(e, enter);
                  }
                }}
                // No scrollbar: one would narrow the textarea but not the copy under it.
                className={`relative block w-full resize-none bg-transparent text-transparent caret-[rgb(var(--accent))] outline-none placeholder:text-chalk2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${field}`}
              />
            </div>
          </div>
          {slim && micButton}
        </div>
      )}

      {!slim && (
        <div className="flex min-h-[48px] items-center gap-1 px-1.5 py-1.5 desk:px-2">
          {recording ? (
            <>
              <button
                type="button"
                onClick={() => {
                  recorder.stop(false);
                  useDesk.setState({ composerSeed: null });
                }}
                className="h-10 rounded-md px-2.5 text-ui text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:h-8"
              >
                Discard
              </button>
              <span className="flex-1" />
              <button
                type="button"
                onClick={() => {
                  recorder.stop(true);
                  useDesk.setState({ composerSeed: null });
                }}
                className="flex h-10 items-center gap-2 rounded-lg bg-accent px-3 text-ui font-semibold text-on-accent desk:h-8"
              >
                <span className="h-2.5 w-2.5 rounded-[2px] bg-on-accent" />
                Stop
              </button>
            </>
          ) : (
            <>
              <label className={tool} title="Attach an image, or paste one">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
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
              {micButton}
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
              <button
                type="button"
                onClick={add}
                disabled={!has}
                title={`Add to ${where} as typed, without asking Slate`}
                className={`flex h-10 min-w-0 shrink items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-ui font-medium disabled:border-transparent disabled:bg-chalk/10 disabled:text-chalk2 desk:h-8 ${
                  agentOn ? "border border-slate-line text-chalk" : "bg-chalk text-slate"
                }`}
              >
                <span className="truncate">
                  Add<span className="hidden min-[420px]:inline"> to {where}</span>
                </span>
                {has && agentOn && <SlateKeys keys="mod+enter" />}
              </button>
              <button
                type="submit"
                disabled={(!has && images.length === 0) || (agentOn && busy)}
                title={
                  !agentOn
                    ? needsKey
                      ? "Add your AI key in Settings to ask Slate"
                      : "The agent is off. Turn it on in Settings to ask Slate"
                    : busy
                      ? "Slate is still answering"
                      : "Ask Slate"
                }
                onClick={(e) => {
                  // The form's Enter is Add while there is no one to ask; this button still asks.
                  if (agentOn) return;
                  e.preventDefault();
                  ask();
                }}
                className={`flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-ui font-semibold disabled:bg-chalk/10 disabled:text-chalk2 desk:h-8 ${
                  agentOn ? "bg-accent text-on-accent" : "bg-chalk/10 text-chalk2"
                }`}
              >
                <IconSend size={15} />
                Ask
                {has && agentOn && !busy && <SlateKeys keys="enter" dark />}
              </button>
            </>
          )}
        </div>
      )}
    </form>
  );
}
