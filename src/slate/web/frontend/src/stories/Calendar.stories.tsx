import type { Meta, StoryObj } from "@storybook/react-vite";
import type { DeskParams, SlateParams } from "./StoryApp";
import { tid } from "./mockApi";

/**
 * The calendar, from an optional duration on actionable items. A due time
 * plus a duration is a block; a due time alone is a deadline point; a date alone
 * waits in Anytime. Plan fits Anytime items into free time in marigold, for you to
 * apply or dismiss. Real shell and route tree against mockApi.ts.
 */
const meta: Meta = {
  title: "Calendar",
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
  globals: { ...story.globals, viewport: { value: "mobile2", isRotated: false } },
});

/** Today: blocks with a length, the 5 PM deadline as a point, and Anytime above. */
export const Day = view("/calendar", { agentClosed: true });
export const DayDark = dark(Day);
export const DayPhone = phone(view("/calendar"));
export const DayPhoneDark = dark(DayPhone);
/**
 * Plan places Anytime items, longest first, into gaps in the owner's planning hours,
 * around the times marked unavailable (shaded). No AI call.
 */
export const DayPlan = view("/calendar/plan", { agentClosed: true });
export const DayPlanPhone = phone(view("/calendar/plan"));
export const DayPlanPhoneDark = dark(DayPlanPhone);
/** Seven days from today. Repeating items draw their later runs as dashed ghosts. */
export const Week = view("/calendar/week", { agentClosed: true });
export const WeekDark = dark(Week);
/** On a phone the week is a list: how full each day is, then its timed items. */
export const WeekPhone = phone(view("/calendar/week"));
export const WeekPhoneDark = dark(WeekPhone);
/** Beside the agent, the calendar is a side panel like Today. */
export const AgentAndCalendar = view("/calendar");
/** Fastmail events beside Slate's items: tinted in their calendar's color. */
export const DayWithCalendarsPhone = phone(view("/calendar"));
/** Without other calendars connected, only Slate's own items show. */
export const DayNoCalendars = view("/calendar", { agentClosed: true, calendars: false });
/** Settings → Calendars: Fastmail by app password, and where Slate's items go. */
export const SettingsCalendars = view("/settings/calendars");
export const SettingsCalendarsDark = dark(SettingsCalendars);
export const SettingsCalendarsPhone = phone(view("/settings/calendars"));

/** Duration sits under Due in an item's detail; with a time it says when it ends. */
export const ItemWithDuration = view(
  "/calendar",
  { agentClosed: true },
  { ui: { detailId: tid(52), selectedId: tid(52) } },
);
export const ItemWithDurationPhone = phone(
  view("/calendar", {}, { ui: { detailId: tid(52), selectedId: tid(52) } }),
);
