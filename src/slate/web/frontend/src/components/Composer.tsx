import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isPhone } from "../hooks/useMedia";
import { ApiError, api } from "../lib/api";
import { sendOnEnter } from "../lib/composerKeys";
import { formatDue, formatTime } from "../lib/dates";
import { keyLabels } from "../lib/keys";
import { useGo, usePath } from "../lib/nav";
import {
  useAgentSettings,
  useLookups,
  useNeedsKey,
  useParse,
  useQuickAdd,
  useToday,
} from "../lib/queries";
import { buildSpans } from "../lib/tokens";
import { useDesk } from "../stores/desk";
import { useUI } from "../stores/ui";
import { sendToAgent } from "./Conversation";
import { IconClose, IconImage, IconMic, IconSend } from "./icons";

/** What the shell's keys reach in the capture box: C focuses it, R starts a voice memo. */
export const composer = {
  /** A capture box is on screen. On a phone a list covers it; by hand it is hidden. */
  mounted: false,
  focus: () => {},
  record: () => {},
  fill: (_text: string) => {},
};

/**
 * Hand the agent a request from elsewhere in the app, such as Inbox's Triage. Goes to
 * the capture box wherever it is, and to Settings when the agent cannot answer yet:
 * with the agent off, Enter would file the request itself as a task.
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
    if (composer.mounted) {
      composer.fill(text);
      return;
    }
    // No box on screen: open the agent with the words already in it.
    useDesk.setState({ composerSeed: { text } });
    useDesk.getState().setByHand(false);
    if (isPhone()) go("/");
  };
}

const WAVE = [5, 9, 14, 8, 17, 11, 6, 13, 18, 10, 7, 15, 12, 6, 16, 9, 13, 7, 11, 17, 8, 14, 6, 10];
/** The server accepts memos up to two minutes. */
const MAX_SECONDS = 120;

type Image = { file: File; url: string };

function clock(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function screenName(path: string): string {
  if (path === "/") return "Home";
  if (path.startsWith("/projects/")) return "a project";
  if (path.startsWith("/notes/")) return "a note";
  const name = path.replace(/^\//, "").split("/")[0];
  return name ? name[0].toUpperCase() + name.slice(1) : "Home";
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
 * The slate: one box to capture or ask. It is dark in both themes and written on in chalk.
 * Words the parser understands turn marigold as you type, before anything is sent.
 * Enter asks Slate; Ctrl Enter files the line as typed, which is also what Enter does
 * while the agent is off.
 */
export function Composer({ autoFocus }: { autoFocus?: boolean }) {
  const qc = useQueryClient();
  const seed = useDesk((s) => s.composerSeed);
  const busy = useDesk((s) => (s.live ?? []).some((x) => x.streaming));
  const settings = useAgentSettings().data;
  const go = useGo();
  const path = usePath();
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
  const lookups = useLookups();
  const today = useToday();
  const quickAdd = useQuickAdd();
  const parsed = useParse(text).data;
  const data = text.trim() ? parsed : undefined;
  const spans = buildSpans(text, data?.tokens ?? []);
  const needsKey = useNeedsKey();
  // Off, or on without an AI key: Enter files what you typed, as written.
  const agentOn = settings?.enabled !== false && !needsKey;

  const askForKey = () =>
    useUI.getState().toast({
      message: "Add your AI key to use voice memos.",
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
        askForKey();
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

  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(52, el.scrollHeight))}px`;
  });

  useEffect(() => {
    composer.focus = () => input.current?.focus();
    composer.record = () => (needsKey ? askForKey() : void recorder.start());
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

  /** Skip the model: file the line exactly as the parser read it. */
  const addAsTyped = () => {
    if (!text.trim()) return;
    if (data && !data.title.trim()) {
      useUI.getState().toast({ tone: "error", message: "Add a title as well." });
      return;
    }
    const typed = text;
    quickAdd.mutate(
      {
        text,
        create_missing: Boolean(data?.unknown_project || data?.unknown_labels.length),
      },
      {
        onSuccess: (task) => useUI.getState().toast({ message: `Added ${task.key}` }),
        // Not saved: put the words back, unless something newer is being typed.
        onError: () => setText((now) => (now.trim() ? now : typed)),
      },
    );
    setText("");
    setVoice(false);
  };

  const send = () => {
    const value = text.trim();
    if (!value && images.length === 0) return;
    if (!agentOn) {
      addAsTyped();
      return;
    }
    if (busy) return;
    void sendToAgent(qc, {
      content: value,
      images: images.map((i) => i.file),
      voice,
      screen: screenName(path),
    });
    setText("");
    setImages([]);
    setVoice(false);
  };

  const addFiles = (files: FileList | File[]) => {
    if (!agentOn) {
      // Only the agent reads images; without it an attached image would go nowhere.
      useUI.getState().toast({
        message: needsKey
          ? "Add your AI key to send images to the agent."
          : "Turn the agent on to send it images.",
        action: { label: "Settings", run: () => go("/settings/agents") },
      });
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
  const modeLabel = needsKey
    ? "No AI key"
    : !agentOn
      ? "Agent off"
      : settings?.mode === "apply"
        ? "Apply"
        : "Propose";
  const field = "px-4 pb-1 pt-3.5 text-title whitespace-pre-wrap break-words";

  return (
    <form
      aria-label="Capture or ask"
      className="rounded-2xl bg-slate shadow-float ring-1 ring-slate-line focus-within:ring-chalk2/60"
      onSubmit={(e) => {
        e.preventDefault();
        send();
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
            // biome-ignore lint/a11y/noAutofocus: the home screen opens ready to type (desktop)
            autoFocus={autoFocus}
            aria-label="Capture a thought or ask Slate"
            placeholder={
              agentOn
                ? "Capture a thought, or ask about your day"
                : "Capture a thought: Call Sam fri"
            }
            spellCheck={false}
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
              // Cmd/Ctrl+Enter files the line as typed; otherwise the shared composer keys.
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addAsTyped();
              } else if (e.key === "Escape") {
                e.currentTarget.blur();
              } else {
                sendOnEnter(e, send);
              }
            }}
            className={`relative block w-full resize-none bg-transparent text-transparent caret-[rgb(var(--accent))] outline-none placeholder:text-chalk2 ${field}`}
          />
        </div>
      )}

      <div className="flex h-12 items-center gap-1 pl-1.5 pr-1.5 desk:pl-2.5 desk:pr-2">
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
            <label
              className="flex h-11 w-11 cursor-pointer items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:h-8 desk:w-8"
              title="Attach an image, or paste one"
            >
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
            <button
              type="button"
              aria-label="Record a voice memo"
              title="Record a voice memo (R)"
              disabled={transcribing}
              onClick={() => (needsKey ? askForKey() : void recorder.start())}
              className="flex h-11 w-11 items-center justify-center rounded-md text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:h-8 desk:w-8"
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
            {chips.length > 0 && agentOn && (
              <span className="hidden items-center gap-1.5 whitespace-nowrap pr-2 text-meta text-chalk2 wide:flex">
                <SlateKeys keys="mod+enter" /> add as typed
              </span>
            )}
            <button
              type="button"
              onClick={() => go("/settings/agents")}
              title={
                needsKey
                  ? "Add your AI key in Settings to talk to the agent. Until then Enter adds what you typed."
                  : !agentOn
                    ? "The agent is off: Enter adds what you typed. Turn it on in Settings."
                    : settings?.mode === "apply"
                      ? "Slate applies changes at once. Deletes still wait for you."
                      : "Slate proposes changes and waits for you."
              }
              className="hidden h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-meta text-chalk2 hover:bg-chalk/10 hover:text-chalk desk:flex"
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  !agentOn ? "bg-chalk2" : settings?.mode === "apply" ? "bg-done" : "bg-accent"
                }`}
              />
              {modeLabel}
            </button>
            <button
              type="submit"
              aria-label={agentOn ? "Send" : "Add"}
              disabled={(!text.trim() && images.length === 0) || (agentOn && busy)}
              className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent text-on-accent disabled:bg-chalk/10 disabled:text-chalk2 desk:h-8 desk:w-8"
            >
              <IconSend size={16} />
            </button>
          </>
        )}
      </div>
    </form>
  );
}
