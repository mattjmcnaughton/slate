import type { Meta, StoryObj } from "@storybook/react-vite";
import type { DeskParams, SlateParams } from "./StoryApp";
import { mid, pid, tid } from "./mockApi";

/**
 * The app as it ships: the agent is home, every list opens beside it as a side panel,
 * and Ctrl J hides the agent so the app is worked by hand. These are the real
 * components and route tree against mockApi.ts.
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

// --- Agent home ---------------------------------------------------------------------

/** A fresh day: the date, where things stand, and the slate ready to type on. */
export const Home = view("/", { conversation: "none" });
export const HomeDark = dark(Home);
/** A new account: nothing connected yet, so home lists what to set up first. */
export const HomeSetup = view(
  "/",
  { conversation: "none", setup: true, modelKey: "none", calendars: false },
  { scenario: "empty" },
);
export const HomeSetupDark = dark(HomeSetup);
/** Replies carry what the agent changed and proposals you answer in place. */
export const HomeConversation = view("/");
export const HomeConversationDark = dark(HomeConversation);
/** Words the parser understands turn marigold as you type, before anything is sent. */
export const HomeTyping = view("/", {
  conversation: "none",
  composer: { text: "Call Sam about the offsite fri 5pm #q1 @calls p2" },
});
export const HomeRecording = view("/", { conversation: "none", composer: { recording: true } });
export const HomeRecordingDark = dark(HomeRecording);
/** The caret blinks only while the agent is working. Hand edits never wait for it. */
export const HomeStreaming = view("/", { conversation: "streaming" });
export const HomeLoading = view("/", { conversation: "none" }, { scenario: "loading" });
export const HomePhone = phone(view("/"));
/** The agent is on but has no key: typing files items, and the home says where to add one. */
export const HomeNoKey = view("/", { conversation: "none", modelKey: "none" });
export const HomeNoKeyPhone = phone(HomeNoKey);

// --- Side panels ----------------------------------------------------------------------

export const AgentAndToday = view("/today");
export const AgentAndTodayDark = dark(AgentAndToday);
export const AgentAndUpcoming = view("/upcoming");
export const AgentAndInbox = view("/inbox");
export const AgentAndProject = view(`/projects/${pid(1)}`);
export const AgentAndNotes = view("/notes");
export const AgentAndNote = view(`/notes/${tid(45)}`);
export const AgentAndHabits = view("/types/habit");
/** An item opens inside the panel it came from, with a way back. */
export const AgentAndItemDetail = view(
  "/today",
  {},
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
export const PanelLoading = view("/today", {}, { scenario: "loading" });
export const TodayPhone = phone(view("/today"));

// --- By hand ----------------------------------------------------------------------------

/** The agent hidden: the same panels are the whole app. */
export const ByHandToday = view("/today", { byHand: true });
export const ByHandTodayDark = dark(ByHandToday);
export const ByHandProjectBoard = view(`/projects/${pid(1)}`, { byHand: true, board: true });
export const ByHandProjectBoardDark = dark(ByHandProjectBoard);
export const ByHandNotes = view("/notes", { byHand: true });

// --- Background agents --------------------------------------------------------------------

/** J and K move between proposals, A applies, X dismisses. Each answer offers an undo. */
export const ReviewQueue = view("/review");
export const ReviewQueueDark = dark(ReviewQueue);
export const ReviewQueueByHand = view("/review", { byHand: true });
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
export const QuickAdd = view("/today", { byHand: true }, { ui: { quickAdd: true } });

// --- MCP agents and assignees ---------------------------------------------------------------

/** Claude Code works SLT-29 from its queue: its changes and comment carry its name in marigold. */
export const AgentAttributedDetail = view(
  `/projects/${pid(4)}`,
  { byHand: true },
  { ui: { detailId: tid(29), selectedId: tid(29) } },
);
export const AgentAttributedDetailDark = dark(AgentAttributedDetail);
export const AgentAttributedDetailPhone = phone(
  view(`/projects/${pid(4)}`, {}, { ui: { detailId: tid(29) } }),
);
/** A assigns: people, then the named agents MCP clients act as. */
export const AssigneeMenu = view(
  `/projects/${pid(4)}`,
  { byHand: true },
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
  { byHand: true },
  { ui: { assigneeFilter: `agent:${mid(1)}` } },
);
/** A draft from a named agent names it, instead of “An MCP client”. */
export const ReviewFromNamedAgent = view("/review", { quiet: true, byHand: true });
/** Named agents with their connections; revoked ones stay, muted. Names rename in place. */
export const SettingsConnectedAgents = view("/settings/agents");
/** An MCP client's sign-in, with Act as: the agent it joined before, another, or a new one. */
export const ConnectActAs = view("/connect");
export const ConnectActAsPhone = phone(ConnectActAs);
