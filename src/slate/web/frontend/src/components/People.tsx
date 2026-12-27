import type { Actor, Assignee } from "../lib/api";
import { useAgents, useMcpAgents, useMe } from "../lib/queries";

/**
 * Who did something or works on it: you, Slate (the sidebar), a background agent, or a
 * named MCP agent such as Claude Code. Agents carry the marigold: it is the agent's hand.
 */
export interface Who {
  name: string;
  agent: boolean;
  /** Whose initials the avatar shows when not the name ("You" shows yours). */
  avatar?: string;
}

const NAMES: Record<string, string> = {
  agent: "Slate",
  mcp: "An MCP client",
  duplicates: "Duplicate detection",
  triage: "Triage",
  categorize: "Categorize",
  cleanup: "Clean up",
  calendar: "Your calendar",
};

/** Who made a change: the chat agent, a named MCP agent, or a background agent by name. */
export function useAgentName(): (origin: string, agentId?: string | null) => string {
  const agents = useAgents().data;
  const mcp = useMcpAgents().data;
  return (origin, agentId) =>
    (agentId ? mcp?.find((a) => a.id === agentId)?.name : undefined) ??
    agents?.find((a) => a.key === origin)?.name ??
    NAMES[origin] ??
    origin;
}

/** The author of an activity entry or comment; nothing set means you, in the browser. */
export function useActor(): (a: Actor) => Who {
  const name = useAgentName();
  const me = useMe().data;
  return (a) =>
    a.agent_id || a.via
      ? { name: name(a.via ?? "mcp", a.agent_id), agent: true }
      : { name: "You", agent: false, avatar: me?.name };
}

/** A name for an assignee ref from activity data ("agent:<id>" or "user:<id>"). */
export function useAssigneeName(): (ref: string) => string {
  const me = useMe().data;
  const agents = useMcpAgents().data;
  return (ref) => {
    const [kind, id] = ref.split(":");
    if (kind === "agent") return agents?.find((a) => a.id === id)?.name ?? "an agent";
    return me && me.id === id ? "you" : "someone";
  };
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

/** Initials in a circle: marigold for an agent, quiet ink for a person. */
export function Avatar({ name, agent, avatar, size = 16 }: Who & { size?: number }) {
  return (
    <span
      aria-hidden
      title={name}
      className={`inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold leading-none ${
        agent ? "bg-accent text-on-accent" : "bg-ink/10 text-ink2"
      }`}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.42)) }}
    >
      {initials(avatar ?? name)}
    </span>
  );
}

export function AssigneeAvatar({ assignee, size }: { assignee: Assignee; size?: number }) {
  return <Avatar name={assignee.name} agent={assignee.kind === "agent"} size={size} />;
}

/** A name as it appears in history: agents in marigold ink. */
export function WhoName({ who }: { who: Who }) {
  return (
    <span className={`font-medium ${who.agent ? "text-accent-ink" : "text-ink2"}`}>{who.name}</span>
  );
}
