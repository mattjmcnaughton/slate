import type { Meta, StoryObj } from "@storybook/react-vite";
import type { SlateParams } from "./StoryApp";
import { Workspace } from "./design/Workspace";
import type { DeskParams } from "./design/desk";
import { notes, pid, tid } from "./mockApi";

/**
 * The approved revamp as a working prototype: the agent is home, every list opens beside
 * it as a side panel, and Ctrl J hides the agent so the app is worked by hand.
 * Data comes from mockApi.ts; nothing here calls a backend that does not exist yet.
 */
const meta: Meta = {
  title: "Revamp",
  render: () => <Workspace />,
};
export default meta;

type Story = StoryObj;
const view = (design: DeskParams, extra: Partial<SlateParams> = {}): Story => ({
  parameters: { slate: { design, ...extra } },
});
const dark = (story: Story): Story => ({ ...story, globals: { theme: "dark" } });

// --- Agent home ---------------------------------------------------------------------

/** A fresh day: the date, where things stand, and the slate ready to type on. */
export const Home = view({ path: "/", conversation: "none" });
export const HomeDark = dark(Home);
/** Replies carry live item rows and proposals you answer in place. */
export const HomeConversation = view({ path: "/" });
export const HomeConversationDark = dark(HomeConversation);
/** Words the parser understands turn marigold as you type, before anything is sent. */
export const HomeTyping = view({
  path: "/",
  conversation: "none",
  composer: { text: "Call Sam about the offsite fri 5pm #q1 @calls p2" },
});
export const HomeRecording = view({
  path: "/",
  conversation: "none",
  composer: { recording: true },
});
export const HomeRecordingDark = dark(HomeRecording);
export const HomeWithImages = view({
  path: "/",
  conversation: "none",
  composer: { text: "Turn these into tasks", images: 2 },
});
/** The caret blinks only while the agent is working. Hand edits never wait for it. */
export const HomeStreaming = view({ path: "/", conversation: "streaming" });
export const HomeLoading = view({ path: "/", conversation: "none" }, { scenario: "loading" });

// --- Side panels ----------------------------------------------------------------------

export const AgentAndToday = view({ path: "/today" });
export const AgentAndTodayDark = dark(AgentAndToday);
export const AgentAndUpcoming = view({ path: "/upcoming" });
export const AgentAndInbox = view({ path: "/inbox" });
export const AgentAndProject = view({ path: `/projects/${pid(1)}` });
export const AgentAndNotes = view({ path: "/notes" });
export const AgentAndNote = view({ path: `/notes/${notes[0].id}` });
export const AgentAndHabits = view({ path: "/types/habit" });
/** An item opens inside the panel it came from, with a way back. */
export const AgentAndItemDetail = view(
  { path: "/today" },
  { ui: { detailId: tid(10), selectedId: tid(10) } },
);
/** Rows the size of real rows hold the layout until the data lands. */
export const PanelLoading = view({ path: "/today" }, { scenario: "loading" });

// --- By hand ----------------------------------------------------------------------------

/** The agent hidden: the same panels are the whole app. */
export const ByHandToday = view({ path: "/today", byHand: true });
export const ByHandTodayDark = dark(ByHandToday);
export const ByHandProjectBoard = view({ path: `/projects/${pid(1)}`, byHand: true, board: true });
export const ByHandProjectBoardDark = dark(ByHandProjectBoard);
export const ByHandNotes = view({ path: "/notes", byHand: true });

// --- Background agents --------------------------------------------------------------------

/** J and K move between proposals, A applies, X dismisses. Each answer offers an undo. */
export const ReviewQueue = view({ path: "/review" });
export const ReviewQueueDark = dark(ReviewQueue);
export const ReviewQueueByHand = view({ path: "/review", byHand: true });
export const ReviewQueueEmpty = view({ path: "/review", quiet: true });

// --- Settings -----------------------------------------------------------------------------

export const SettingsTypes = view({ path: "/settings/types/habit" });
export const SettingsTypesDark = dark(SettingsTypes);
/** Notes have no status or due date. */
export const SettingsTypeNote = view({ path: "/settings/types/note" });
export const SettingsNewType = view({ path: "/settings/types/new" });
export const SettingsHowIWork = view({ path: "/settings/rules" });
export const SettingsHowIWorkDark = dark(SettingsHowIWork);
export const SettingsHowIWorkEditing = view({ path: "/settings/rules", editingRules: true });
export const SettingsAgents = view({ path: "/settings/agents" });
export const SettingsAgentsDark = dark(SettingsAgents);

// --- Layers over the workspace -----------------------------------------------------------------

export const CommandPalette = view({ path: "/" }, { ui: { palette: "commands" } });
export const CommandPaletteDark = dark(CommandPalette);
export const QuickAdd = view({ path: "/today", byHand: true }, { ui: { quickAdd: true } });
