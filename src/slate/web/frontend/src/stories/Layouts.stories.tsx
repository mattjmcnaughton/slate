import type { Meta, StoryObj } from "@storybook/react-vite";
import type { DeskParams } from "./StoryApp";
import { LayoutProto, type ProtoProps } from "./layouts/LayoutProto";

/**
 * A decision, not the app: three ways to organize the agent and the lists, to replace
 * today's mix of a Home conversation, side panels, and "by hand". Each prototype runs on
 * the real panels, conversation, and keys, so click around: the rail and tabs navigate,
 * Ctrl J reaches the agent, and the slate bar adds and asks against the mock API.
 *
 * Today's app is under Revamp, for comparison.
 */
const meta: Meta = {
  title: "Layout options",
};
export default meta;

type Story = StoryObj;
const proto = (name: string, props: ProtoProps, desk: DeskParams = {}): Story => ({
  name,
  render: () => <LayoutProto {...props} />,
  parameters: {
    slate: {
      frame: "/today",
      desk: { conversation: props.fresh ? "none" : "demo", ...desk },
    },
  },
});
const dark = (story: Story): Story => ({
  ...story,
  name: `${story.name}, Slate theme`,
  globals: { ...story.globals, theme: "dark" },
});
const phone = (story: Story): Story => ({
  ...story,
  name: `${story.name}, phone`,
  globals: { ...story.globals, viewport: { value: "mobile2", isRotated: false } },
});

// --- A. Side by side ----------------------------------------------------------------------
// You land on Today. The agent is one column beside every list; Ctrl J opens and closes it.
// The list adds by hand, the agent's box asks, and rows the agent changed carry its mark.

export const SideBySide = proto("A. Side by side", { model: "beside", agent: true });
export const SideBySideDark = dark(SideBySide);
/** The column closed: the same lists, full width, with an item open beside its list. */
export const SideBySideClosed = proto("A. Side by side, agent closed", {
  model: "beside",
  detail: 10,
});
/** A new day: the column opens on where things stand and a few ways to start. */
export const SideBySideFreshDay = proto("A. Side by side, a new day", {
  model: "beside",
  agent: true,
  fresh: true,
});
/** A new account: the setup steps live in the agent column, next to an empty Today. */
export const SideBySideSetup: Story = {
  ...proto(
    "A. Side by side, first run",
    { model: "beside", agent: true, fresh: true },
    { setup: true, modelKey: "none", calendars: false },
  ),
};
export const SideBySideTyping = proto("A. Side by side, typing", {
  model: "beside",
  agent: true,
  typing: "Call Sam about the offsite fri 5pm #q1 p2",
});

// --- B. One bar ---------------------------------------------------------------------------
// You land on Today, full width. One slate bar sits on every screen and replaces the
// lists' add lines and the quick-add dialog: Enter adds, Ctrl Enter asks. The conversation
// rises from the bar as a sheet and folds back to one line.

export const OneBar = proto("B. One bar", { model: "bar" });
export const OneBarDark = dark(OneBar);
export const OneBarTyping = proto("B. One bar, typing", {
  model: "bar",
  typing: "Call Sam about the offsite fri 5pm #q1 p2",
});
export const OneBarAsking = proto("B. One bar, conversation open", { model: "bar", agent: true });
export const OneBarAskingDark = dark(OneBarAsking);

// --- C. Two rooms -------------------------------------------------------------------------
// The agent and the lists never share the screen. Ask Slate is a place; lists are worked
// by hand at full width; Ctrl J flips between the two and keeps your place in each.

export const TwoRoomsAsk = proto("C. Two rooms, Ask", { model: "rooms", agent: true });
export const TwoRoomsAskDark = dark(TwoRoomsAsk);
export const TwoRoomsLists = proto("C. Two rooms, lists", { model: "rooms" });
export const TwoRoomsListsDark = dark(TwoRoomsLists);

// --- Phones -------------------------------------------------------------------------------
// A and B are the same design on a phone: one docked bar on every list, with Add and Ask,
// and the conversation as a sheet over the list. C keeps today's Ask tab.

export const PhoneBar = phone(proto("A and B", { model: "bar" }));
export const PhoneBarDark = dark(PhoneBar);
export const PhoneBarTyping = phone(
  proto("A and B, typing", { model: "bar", typing: "Call Sam fri 5pm #q1 p2" }),
);
export const PhoneBarAsking = phone(
  proto("A and B, conversation open", { model: "bar", agent: true }),
);
export const PhoneBarAskingDark = dark(PhoneBarAsking);
// The docked bar the other way round: Ask is the main button and what Enter does, with
// Add next to it. Compare with the three stories above, where Add is the main button.
export const PhoneBarAskFirst = phone(
  proto("A and B, Ask first", { model: "bar", phonePrimary: "ask" }),
);
export const PhoneBarAskFirstTyping = phone(
  proto("A and B, Ask first, typing", {
    model: "bar",
    phonePrimary: "ask",
    typing: "Call Sam fri 5pm #q1 p2",
  }),
);
export const PhoneBarAskFirstAsking = phone(
  proto("A and B, Ask first, conversation open", {
    model: "bar",
    phonePrimary: "ask",
    agent: true,
  }),
);
export const PhoneRoomsAsk = phone(proto("C. Ask tab", { model: "rooms", agent: true }));
export const PhoneRoomsAskDark = dark(PhoneRoomsAsk);
export const PhoneRoomsLists = phone(proto("C. Today tab", { model: "rooms" }));
