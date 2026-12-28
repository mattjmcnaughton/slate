import type { Meta, StoryObj } from "@storybook/react-vite";
import type { DeskParams, SlateParams } from "./StoryApp";
import { mid, pid, tid } from "./mockApi";

/**
 * The app as it ships: you land on Today, every list is the main area, and Slate, the
 * agent, is one column beside it that Ctrl J shows and hides. On a phone the slate is
 * docked above the tabs and the conversation is a sheet over the list. These are the
 * real components and route tree against mockApi.ts.
 */
const meta: Meta = {
  title: "Revamp",
  render: () => <></>,
};
export default meta;

type Story = StoryObj;
const view = (route: string, desk: DeskParams = {}, extra: Partial<SlateParams> = {}): Story => ({
  parameters: { slate: { route, desk, ...extra } },
});
const dark = (story: Story): Story => ({ ...story, globals: { theme: "dark" } });
const phone = (story: Story): Story => ({
  ...story,
  globals: { viewport: { value: "mobile2", isRotated: false } },
});
/** What the agent changed in the demo conversation: those rows carry its mark. */
const touched = [tid(2), tid(13)];

// --- Landing: Today, with Slate beside it ---------------------------------------------

/** A new day: Today, and in Slate's column the date, where things stand, and ways to start. */
export const Landing = view("/", { conversation: "none" });
export const LandingDark = dark(Landing);
/** A new account: nothing connected yet, so Slate's column lists what to set up first. */
export const FirstRun = view(
  "/",
  { conversation: "none", setup: true, modelKey: "none", calendars: false },
  { scenario: "empty" },
);
export const FirstRunDark = dark(FirstRun);
/** With a key saved, the next step is the background agents: all off until switched on. */
export const FirstRunAgents = view(
  "/",
  { conversation: "none", setup: true, calendars: false },
  { scenario: "empty" },
);
export const FirstRunAgentsDark = dark(FirstRunAgents);
/** Replies carry what the agent changed and proposals you answer in place. */
export const AgentConversation = view("/today", { touched });
export const AgentConversationDark = dark(AgentConversation);
/** Two actions, always: Enter asks Slate, Ctrl Enter adds the line as typed. */
export const AgentTyping = view("/today", {
  conversation: "none",
  composer: { text: "Call Sam about the offsite fri 5pm #q1 @calls p2" },
});
export const AgentRecording = view("/today", {
  conversation: "none",
  composer: { recording: true },
});
export const AgentRecordingDark = dark(AgentRecording);
/** The caret blinks only while the agent is working. Add still works while it does. */
export const AgentStreaming = view("/today", { conversation: "streaming" });
export const AgentLoading = view("/today", { conversation: "none" }, { scenario: "loading" });
/** The agent is on but has no key: Enter adds, and the column says where to add one. */
export const AgentNoKey = view("/today", { conversation: "none", modelKey: "none" });
/** Earlier conversations, newest first. Archiving hides one and deletes nothing. */
export const AgentHistory = view("/today", { agentList: true });
export const AgentHistoryDark = dark(AgentHistory);
/** A new conversation: it is saved once its first message is sent. */
export const AgentNewConversation = view("/today", { fresh: true });
/** The agent filling the window, with its conversations beside it. */
export const AgentFullScreen = view("/today", { agentFull: true, touched });
export const AgentFullScreenDark = dark(AgentFullScreen);
/** Ctrl J hides the column: the same lists at full width, with Slate's mark at the edge. */
export const AgentClosed = view("/today", { agentClosed: true, touched });
export const AgentClosedDark = dark(AgentClosed);

// --- Lists --------------------------------------------------------------------------

export const Upcoming = view("/upcoming");
export const Inbox = view("/inbox");
export const Project = view(`/projects/${pid(1)}`);
export const ProjectBoard = view(`/projects/${pid(1)}`, { agentClosed: true, board: true });
export const ProjectBoardDark = dark(ProjectBoard);
export const Notes = view("/notes");
export const Note = view(`/notes/${tid(45)}`);
export const Habits = view("/types/habit");
/** Beside the agent, an item opens over its list, with a way back. */
export const ItemDetail = view("/today", {}, { ui: { detailId: tid(10), selectedId: tid(10) } });
/** With the agent hidden, an item opens beside its list. */
export const ItemDetailAgentClosed = view(
  "/today",
  { agentClosed: true },
  { ui: { detailId: tid(10), selectedId: tid(10) } },
);
/** A habit: missed days lapse instead of going overdue, and done days count as a streak. */
export const HabitDetail = view(
  "/types/habit",
  {},
  { ui: { detailId: tid(8), selectedId: tid(8) } },
);
export const HabitDetailDark = dark(HabitDetail);
export const HabitDetailPhone = phone(
  view("/types/habit", {}, { ui: { detailId: tid(8), selectedId: tid(8) } }),
);
/** A note makes tasks and lists the ones made from it. */
export const NoteWithTasks = view(`/notes/${tid(46)}`);
/** A task made from a note links back to it. */
export const TaskFromNote = view(
  `/projects/${pid(3)}`,
  {},
  { ui: { detailId: tid(26), selectedId: tid(26) } },
);
/** Rows the size of real rows hold the layout until the data lands. */
export const ListLoading = view("/today", {}, { scenario: "loading" });

// --- Phone ----------------------------------------------------------------------------

/** Every list has the slate docked above the tabs: one line until you type. */
export const PhoneToday = phone(view("/", { conversation: "none" }));
export const PhoneTodayDark = dark(PhoneToday);
/** Ask is the main button, with Add next to it. Add saves at once. */
export const PhoneTyping = phone(
  view("/", { conversation: "none", composer: { text: "Call Sam fri 5pm #q1 p2" } }),
);
/** The conversation is a sheet over the list you were on. */
export const PhoneConversation = phone(view("/today", { agentSheet: true, touched }));
export const PhoneConversationDark = dark(PhoneConversation);
export const PhoneHistory = phone(view("/today", { agentSheet: true, agentList: true }));
export const PhoneInbox = phone(view("/inbox"));
/** A new account on a phone: Slate's sheet opens with the welcome and the setup steps. */
export const PhoneFirstRun = phone(
  view(
    "/",
    { conversation: "none", setup: true, modelKey: "none", calendars: false, agentSheet: true },
    { scenario: "empty" },
  ),
);
export const PhoneFirstRunDark = dark(PhoneFirstRun);
export const PhoneNoKey = phone(view("/", { conversation: "none", modelKey: "none" }));

// --- Background agents --------------------------------------------------------------------

/** J and K move between proposals, A applies, X dismisses. Each answer offers an undo. */
export const ReviewQueue = view("/review");
export const ReviewQueueDark = dark(ReviewQueue);
export const ReviewQueueAgentClosed = view("/review", { agentClosed: true });
export const ReviewQueueEmpty = view("/review", { quiet: true });

// --- Settings -----------------------------------------------------------------------------

/** Habits ship with Slate: missed days lapse. */
export const SettingsTypes = view("/settings/types/habit");
export const SettingsTypesDark = dark(SettingsTypes);
/** Notes have no status or due date. */
export const SettingsTypeNote = view("/settings/types/note");
export const SettingsNewType = view("/settings/types/new");
export const SettingsHowIWork = view("/settings/rules");
export const SettingsHowIWorkDark = dark(SettingsHowIWork);
export const SettingsHowIWorkEditing = view("/settings/rules", { editingRules: true });
export const SettingsAgents = view("/settings/agents");
export const SettingsAgentsDark = dark(SettingsAgents);
/** Bring your own key: none saved yet. */
export const SettingsAgentsNoKey = view("/settings/agents", { modelKey: "none" });
export const SettingsAgentsNoKeyPhone = phone(SettingsAgentsNoKey);
/** A saved OpenRouter key, shown by its last four characters. */
export const SettingsAgentsSavedKey = view("/settings/agents");
export const SettingsAgentsSavedKeyPhone = phone(SettingsAgentsSavedKey);
/** The server has no encryption key, so keys cannot be stored. */
export const SettingsAgentsKeysUnavailable = view("/settings/agents", { modelKey: "unavailable" });
export const SettingsGeneral = view("/settings/general");
/** Export everything, and the Trash: deleted items wait 30 days. */
export const SettingsData = view("/settings/data");
export const SettingsDataDark = dark(SettingsData);
export const SettingsDataPhone = phone(SettingsData);
export const SettingsDataEmpty = view("/settings/data", {}, { scenario: "empty" });

// --- Layers over the workspace -----------------------------------------------------------------

export const CommandPalette = view("/", {}, { ui: { palette: "commands" } });
export const CommandPaletteDark = dark(CommandPalette);
export const QuickAdd = view("/today", { agentClosed: true }, { ui: { quickAdd: true } });

// --- MCP agents and assignees ---------------------------------------------------------------

/** Claude Code works SLT-29 from its queue: its changes and comment carry its name in marigold. */
export const AgentAttributedDetail = view(
  `/projects/${pid(4)}`,
  { agentClosed: true },
  { ui: { detailId: tid(29), selectedId: tid(29) } },
);
export const AgentAttributedDetailDark = dark(AgentAttributedDetail);
export const AgentAttributedDetailPhone = phone(
  view(`/projects/${pid(4)}`, {}, { ui: { detailId: tid(29) } }),
);
/** A assigns: people, then the named agents MCP clients act as. */
export const AssigneeMenu = view(
  `/projects/${pid(4)}`,
  { agentClosed: true },
  {
    ui: {
      detailId: tid(32),
      selectedId: tid(32),
      menu: { kind: "assignee", taskIds: [tid(32)], anchor: { x: 760, y: 190 } },
    },
  },
);
/** All items, filtered to Claude Code's queue (subtasks included). */
export const AllItemsByAgent = view(
  "/all",
  { agentClosed: true },
  { ui: { assigneeFilter: `agent:${mid(1)}` } },
);
/** A draft from a named agent names it, instead of “An MCP client”. */
export const ReviewFromNamedAgent = view("/review", { quiet: true, agentClosed: true });
/** Named agents with their connections; revoked ones stay, muted. Names rename in place. */
export const SettingsConnectedAgents = view("/settings/agents");
/** An MCP client's sign-in, with Act as: the agent it joined before, another, or a new one. */
export const ConnectActAs = view("/connect");
export const ConnectActAsPhone = phone(ConnectActAs);
