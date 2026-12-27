import { useState } from "react";
import { ApiError, type ModelKeyIn, type ModelKeyProvider, type ModelKeyView } from "../lib/api";
import { useModelKey, useModelKeyMutations } from "../lib/queries";
import { useUI } from "../stores/ui";

const DEFAULT_MODEL = "openai/gpt-6-luna";
const DEFAULT_TRANSCRIBE = "openai/gpt-4o-mini-transcribe";

const field =
  "field h-11 text-body desk:h-9 desk:text-ui disabled:opacity-50 placeholder:text-ink3";

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children
    <label className="block">
      <span className="block text-ui font-medium text-ink">{label}</span>
      {hint && <span className="mt-0.5 block text-meta text-ink3">{hint}</span>}
      <span className="mt-1.5 block">{children}</span>
    </label>
  );
}

/** "OpenRouter key …abcd, model X": what is saved, never the key itself. */
export function describeKey(view: ModelKeyView): string {
  const who = view.provider === "openrouter" ? "OpenRouter key" : "OpenAI-compatible key";
  const model = view.model ?? (view.provider === "openrouter" ? DEFAULT_MODEL : null);
  return `${who} …${view.hint ?? ""}${model ? `, model ${model}` : ""}`;
}

function KeyForm({
  view,
  disabled,
  onCancel,
}: {
  view: ModelKeyView | undefined;
  disabled: boolean;
  onCancel?: () => void;
}) {
  const { save } = useModelKeyMutations();
  const [provider, setProvider] = useState<ModelKeyProvider>(view?.provider ?? "openrouter");
  const [key, setKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(view?.base_url ?? "");
  const [model, setModel] = useState(view?.model ?? "");
  const [voice, setVoice] = useState(view?.transcribe_model ?? "");
  const compatible = provider === "openai_compatible";
  const ready =
    key.trim() !== "" && (!compatible || (baseUrl.trim() !== "" && model.trim() !== ""));
  const error = save.error instanceof ApiError ? save.error.message : save.error?.message;

  const submit = () => {
    if (!ready || save.isPending) return;
    const body: ModelKeyIn = { provider, key: key.trim() };
    if (compatible) body.base_url = baseUrl.trim();
    if (model.trim()) body.model = model.trim();
    if (voice.trim()) body.transcribe_model = voice.trim();
    save.mutate(body, {
      onSuccess: () => {
        setKey("");
        useUI.getState().toast({ message: "AI key saved" });
        onCancel?.();
      },
    });
  };

  return (
    <form
      className="mt-4 flex flex-col gap-4"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="seg w-fit" role="group" aria-label="Provider">
        <button
          type="button"
          aria-pressed={provider === "openrouter"}
          disabled={disabled}
          onClick={() => setProvider("openrouter")}
        >
          OpenRouter
        </button>
        <button
          type="button"
          aria-pressed={compatible}
          disabled={disabled}
          onClick={() => setProvider("openai_compatible")}
        >
          OpenAI-compatible URL
        </button>
      </div>

      {compatible && (
        <Field label="Base URL" hint="An https URL, such as https://api.openai.com/v1">
          <input
            className={field}
            type="url"
            inputMode="url"
            value={baseUrl}
            disabled={disabled}
            placeholder="https://api.openai.com/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </Field>
      )}

      <Field
        label="Key"
        hint={
          provider === "openrouter"
            ? "Make one at openrouter.ai/keys. Stored encrypted; Slate never shows it again."
            : "Stored encrypted. Slate never shows it again."
        }
      >
        <input
          className={field}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={key}
          disabled={disabled}
          placeholder={provider === "openrouter" ? "sk-or-…" : "sk-…"}
          onChange={(e) => setKey(e.target.value)}
        />
      </Field>

      <Field
        label={compatible ? "Model" : "Model (optional)"}
        hint={compatible ? "The model name your provider expects." : `Default: ${DEFAULT_MODEL}`}
      >
        <input
          className={field}
          value={model}
          disabled={disabled}
          spellCheck={false}
          placeholder={compatible ? "gpt-4.1" : DEFAULT_MODEL}
          onChange={(e) => setModel(e.target.value)}
        />
      </Field>

      <Field
        label="Voice model (optional)"
        hint={
          compatible
            ? "Speech-to-text for voice memos. Leave empty to turn voice memos off."
            : `Speech-to-text for voice memos. Default: ${DEFAULT_TRANSCRIBE}`
        }
      >
        <input
          className={field}
          value={voice}
          disabled={disabled}
          spellCheck={false}
          placeholder={compatible ? "gpt-4o-mini-transcribe" : DEFAULT_TRANSCRIBE}
          onChange={(e) => setVoice(e.target.value)}
        />
      </Field>

      {error && (
        <p role="alert" className="text-ui text-red">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          className="btn-primary"
          disabled={disabled || !ready || save.isPending}
          aria-busy={save.isPending}
        >
          {save.isPending ? "Checking the key…" : "Save"}
        </button>
        {onCancel && (
          <button type="button" className="btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        )}
        {view?.provider && (
          <span className="text-meta text-ink3">
            Saving replaces the key, so paste it again even to change only the model.
          </span>
        )}
      </div>
    </form>
  );
}

/**
 * Settings → Agents → AI key. Slate is bring-your-own-key: the agent, voice memos, and
 * triage all use this key, and this is the only place it is ever asked for.
 */
export function ModelKeySection() {
  const { data: view, isLoading, isError, refetch } = useModelKey();
  const { remove } = useModelKeyMutations();
  const [replacing, setReplacing] = useState(false);
  const unavailable = view?.available === false;
  const saved = Boolean(view?.provider);

  return (
    <section aria-labelledby="ai-key" className="mt-2 rounded-lg border border-line px-4 py-4">
      <h3 id="ai-key" className="text-body font-semibold text-ink">
        AI key
      </h3>
      <p className="mt-0.5 max-w-[62ch] text-meta text-ink3">
        Slate runs on your own key: the agent you talk to, voice memos, and the background agents
        below, which read new and changed items after you save unless you turn them off. Messages,
        item text, images, and voice memos go to this provider. Audio is transcribed and not kept.
      </p>

      {isLoading ? (
        <div className="mt-4 space-y-2">
          <span className="skel block h-4 w-60" />
          <span className="skel block h-9 w-full max-w-[420px]" />
        </div>
      ) : isError && !view ? (
        // Not the same as having no key: do not offer to save over one that may be there.
        <p className="mt-3 flex flex-wrap items-center gap-2 text-ui text-ink2">
          Slate could not check for a saved key.
          <button type="button" className="btn btn-sm" onClick={() => refetch()}>
            Try again
          </button>
        </p>
      ) : unavailable ? (
        <>
          <p className="mt-3 rounded-md bg-hover px-3 py-2 text-ui text-ink2">
            AI keys aren't available on this server yet.
          </p>
          <KeyForm view={view} disabled />
        </>
      ) : saved && !replacing && view ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="min-w-0 basis-full text-ui text-ink desk:basis-0 desk:flex-1">
            <span className="mr-2 inline-block h-2 w-2 rounded-full bg-done" aria-hidden />
            {describeKey(view)}
            {view.provider === "openai_compatible" && view.base_url && (
              <span className="block pl-4 text-meta text-ink3">{view.base_url}</span>
            )}
          </span>
          <button type="button" className="btn" onClick={() => setReplacing(true)}>
            Replace
          </button>
          <button
            type="button"
            className="btn hover:!text-red"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            Remove
          </button>
        </div>
      ) : (
        <KeyForm
          key={view?.provider ?? "none"}
          view={view}
          disabled={false}
          onCancel={replacing ? () => setReplacing(false) : undefined}
        />
      )}
    </section>
  );
}
