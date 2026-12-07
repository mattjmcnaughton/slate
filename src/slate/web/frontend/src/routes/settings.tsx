import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { signOut } from "../components/Palette";
import { PageHeader, usePageContext } from "../components/TaskList";
import type { ApiKeyCreated, ApiKeyKind } from "../lib/api";
import { formatShort } from "../lib/dates";
import {
  useAgentSettings,
  useApiKeyMutations,
  useApiKeys,
  useMe,
  usePatchAgentSettings,
  usePatchSettings,
  useSettings,
} from "../lib/queries";
import { useTheme } from "../stores/theme";

export const Route = createFileRoute("/settings")({
  component: Settings,
});

function zones(current: string | undefined): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  const list = intl.supportedValuesOf?.("timeZone") ?? ["UTC", "America/New_York", "Europe/London"];
  return current && !list.includes(current) ? [current, ...list] : list;
}

function Row({
  label,
  hint,
  children,
}: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-b border-line py-4 desk:flex-row desk:items-center desk:gap-6">
      <div className="desk:w-60">
        <div className="text-ui font-medium">{label}</div>
        {hint && <div className="mt-0.5 text-meta text-ink3">{hint}</div>}
      </div>
      <div className="flex-1">{children}</div>
    </div>
  );
}

function Settings() {
  const settings = useSettings().data;
  const me = useMe().data;
  const patch = usePatchSettings();
  const theme = useTheme();
  usePageContext({}, []);
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <div className="mx-auto max-w-[760px] pb-10">
      <PageHeader title="Settings" />
      <div className="mt-4 px-4 desk:px-5">
        <Row label="Time zone" hint="Due dates and Today follow this zone.">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Time zone"
              value={settings?.timezone ?? ""}
              onChange={(e) => patch.mutate({ timezone: e.target.value })}
              className="h-8 w-full max-w-[280px] rounded-md border border-line2 bg-panel px-2 text-ui outline-none focus:border-ink/50"
            >
              {zones(settings?.timezone).map((z) => (
                <option key={z} value={z}>
                  {z.replace(/_/g, " ")}
                </option>
              ))}
            </select>
            {settings && browserZone && browserZone !== settings.timezone && (
              <button
                type="button"
                onClick={() => patch.mutate({ timezone: browserZone })}
                className="text-meta text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
              >
                Use this device’s zone ({browserZone.replace(/_/g, " ")})
              </button>
            )}
          </div>
        </Row>
        <Row label="Theme" hint="Saved on this device.">
          <div
            className="inline-flex rounded-md border border-line p-0.5"
            role="group"
            aria-label="Theme"
          >
            {(["light", "dark"] as const).map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={theme.theme === t}
                onClick={() => theme.setTheme(t)}
                className={`h-7 rounded px-3 text-meta ${
                  theme.theme === t ? "bg-hover text-ink" : "text-ink3 hover:text-ink"
                }`}
              >
                {t === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>
        </Row>
        <Row
          label="Assistant"
          hint="The sidebar assistant (Ctrl/Cmd J) and MCP clients read and change your tasks."
        >
          <AgentSettingsForm />
        </Row>
        <Row
          label="API keys"
          hint="For agents and scripts: send Authorization: Bearer <key>. Keys act as you, in your workspace."
        >
          <ApiKeys />
        </Row>
        <Row
          label="Account"
          hint={me ? `Signed in as ${me.name}${me.email ? ` (${me.email})` : ""}` : undefined}
        >
          <button
            type="button"
            onClick={signOut}
            className="h-8 rounded-md border border-line2 px-3 text-ui text-ink2 hover:bg-hover"
          >
            Sign out
          </button>
        </Row>
      </div>
    </div>
  );
}

function AgentSettingsForm() {
  const s = useAgentSettings().data;
  const patch = usePatchAgentSettings();
  const [md, setMd] = useState<string | null>(null);
  if (!s) return null;
  return (
    <div className="flex flex-col gap-3 text-ui">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={s.enabled}
          onChange={(e) => patch.mutate({ enabled: e.target.checked })}
        />
        Turn on the sidebar assistant
      </label>
      <div className="text-meta text-ink3">
        Model: {s.provider}. Up to {s.daily_message_cap} messages a day. Images are never stored.
      </div>
      <div
        className="inline-flex w-fit rounded-md border border-line p-0.5"
        role="group"
        aria-label="Agent mode"
      >
        {(["suggest", "apply"] as const).map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={s.mode === m}
            onClick={() => patch.mutate({ mode: m })}
            className={`h-7 rounded px-3 text-meta ${
              s.mode === m ? "bg-hover text-ink" : "text-ink3 hover:text-ink"
            }`}
          >
            {m === "suggest" ? "Suggest" : "Apply"}
          </button>
        ))}
      </div>
      <div className="text-meta text-ink3">
        {s.mode === "suggest"
          ? "Agent changes wait as Pending changes until you apply them."
          : "Agent changes happen at once. Deletes still wait for you."}
      </div>
      <label className="flex flex-col gap-1">
        <span className="text-meta text-ink2">AGENT.md: standing instructions</span>
        <textarea
          aria-label="AGENT.md"
          rows={4}
          value={md ?? s.instructions}
          placeholder="Such as: File errands under Home. Keep titles short."
          onChange={(e) => setMd(e.target.value)}
          onBlur={() => {
            if (md !== null && md !== s.instructions) patch.mutate({ instructions: md });
          }}
          className="rounded-md border border-line2 bg-panel p-2 text-ui outline-none focus:border-ink/50"
        />
      </label>
    </div>
  );
}

const inputCls =
  "h-8 rounded-md border border-line2 bg-panel px-2 text-ui outline-none focus:border-ink/50";

function ApiKeys() {
  const keys = useApiKeys().data ?? [];
  const { create, revoke } = useApiKeyMutations();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ApiKeyKind>("rest");
  const [fresh, setFresh] = useState<ApiKeyCreated | null>(null);
  const live = keys.filter((k) => !k.revoked_at);

  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          create.mutate(
            { name: name.trim(), kind },
            {
              onSuccess: (k) => {
                setFresh(k);
                setName("");
              },
            },
          );
        }}
      >
        <input
          aria-label="Key name"
          placeholder="Key name, such as laptop agent"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className={`${inputCls} w-56`}
        />
        <select
          aria-label="Key kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as ApiKeyKind)}
          className={inputCls}
        >
          <option value="rest">REST API</option>
          <option value="mcp">MCP (AI clients at /mcp)</option>
        </select>
        <button
          type="submit"
          disabled={!name.trim() || create.isPending}
          className="h-8 rounded-md bg-ink px-3 text-ui text-panel disabled:opacity-50"
        >
          Create key
        </button>
      </form>
      {fresh && (
        <div className="rounded-md border border-line2 bg-hover p-3 text-meta">
          <div className="mb-1 font-medium">
            Copy “{fresh.name}” now. It will not be shown again.
          </div>
          <code data-testid="new-key" className="block break-all font-mono text-meta">
            {fresh.secret}
          </code>
          {fresh.kind === "mcp" && (
            <div className="mt-2 text-ink2">
              <div className="mb-1">Add it to an MCP client, for example Claude Code:</div>
              <code className="block break-all rounded bg-panel p-2 font-mono text-meta">
                claude mcp add --transport http slate {window.location.origin}/mcp --header
                "Authorization: Bearer {fresh.secret}"
              </code>
              <div className="mt-1 text-ink3">
                MCP keys work only at /mcp. Your Agent mode decides whether their writes apply.
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => setFresh(null)}
            className="mt-2 text-ink underline decoration-ink/30 underline-offset-2 hover:decoration-ink"
          >
            Done
          </button>
        </div>
      )}
      {live.length > 0 && (
        <ul className="divide-y divide-line rounded-md border border-line">
          {live.map((k) => (
            <li key={k.id} className="flex items-center gap-3 px-3 py-2 text-ui">
              <span className="flex-1 truncate">{k.name}</span>
              <span className="chip">{k.kind === "rest" ? "REST" : "MCP"}</span>
              <span className="w-28 text-meta text-ink3">
                {k.last_used_at ? `used ${formatShort(k.last_used_at.slice(0, 10))}` : "never used"}
              </span>
              <button
                type="button"
                onClick={() => revoke.mutate(k.id)}
                className="text-meta text-ink3 hover:text-red-500"
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
