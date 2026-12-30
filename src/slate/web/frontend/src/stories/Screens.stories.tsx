import type { Meta, StoryObj } from "@storybook/react-vite";
import type { SlateParams } from "./StoryApp";
import { aid, pid } from "./mockApi";

/** Whole-app screens: the real shell and route tree against the mock API. */
const meta: Meta = {
  title: "Screens",
  render: () => <></>,
};
export default meta;

type Story = StoryObj;
const screen = (slate: SlateParams, dark = false): Story => ({
  parameters: { slate },
  ...(dark ? { globals: { theme: "dark" } } : {}),
});

export const Today = screen({ route: "/today" });
export const TodayDark = screen({ route: "/today" }, true);
export const TodayEmpty = screen({ route: "/today", scenario: "empty" });
export const TodayLoading = screen({ route: "/today", scenario: "loading" });
export const Upcoming = screen({ route: "/upcoming" });
export const UpcomingDark = screen({ route: "/upcoming" }, true);
export const Triage = screen({ route: "/triage" });
export const TriageEmpty = screen({ route: "/triage", scenario: "empty" });
export const AllTasks = screen({ route: "/all" });
/** Every item by status, in the overall order; Done holds the last week. */
export const AllTasksBoard = screen({ route: "/all", desk: { board: true } });
export const Projects = screen({ route: "/projects" });
/** Projects by status, in the owner's order of projects. */
export const ProjectsBoard = screen({ route: "/projects", desk: { board: true } });
export const ProjectsEmpty = screen({ route: "/projects", scenario: "empty" });
export const ProjectList = screen({ route: `/projects/${pid(1)}` });
export const ProjectBoard = screen({ route: `/projects/${pid(1)}`, desk: { board: true } });
export const ProjectBoardDark = screen(
  { route: `/projects/${pid(1)}`, desk: { board: true } },
  true,
);
export const Area = screen({ route: `/areas/${aid(1)}` });
export const PendingChanges = screen({ route: "/pending" });
export const PendingChangesDark = screen({ route: "/pending" }, true);
export const PendingChangesEmpty = screen({ route: "/pending", scenario: "empty" });
export const Settings = screen({ route: "/settings" });
/** The owner's Access tab: people who asked to use Slate from the landing page. */
export const SettingsAccess = screen({ route: "/settings/access" });
export const SettingsAccessEmpty = screen({ route: "/settings/access", scenario: "empty" });
/** What a visitor who is not signed in sees. /welcome shows it to anyone. */
export const Landing = screen({ route: "/welcome" });
export const LandingDark = screen({ route: "/welcome" }, true);
export const ServerDown = screen({ route: "/today", scenario: "error" });
