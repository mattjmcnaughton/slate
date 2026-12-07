import type { Config } from "tailwindcss";

// Design tokens live in src/index.css as CSS variables, one set per theme.
// This file names them for Tailwind. Storybook's Foundations stories show them all.
const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}", "./.storybook/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Surfaces, back to front.
        bg: v("bg"),
        panel: v("panel"),
        raise: v("raise"),
        hover: v("hover"),
        select: v("select"),
        line: v("line"),
        line2: v("line2"),
        // Your hand: text, the keyboard cursor, primary buttons.
        ink: v("ink"),
        ink2: v("ink2"),
        ink3: v("ink3"),
        // The agent's hand: marigold marks what the agent wrote, parsed, or proposes.
        accent: v("accent"),
        "accent-ink": v("accent-ink"),
        "on-accent": v("on-accent"),
        "accent-soft": "var(--accent-soft)",
        // Behind dialogs and the palette.
        scrim: "var(--scrim)",
        // The slate: the capture box, dark in both themes, written on in chalk.
        slate: v("slate"),
        "slate-line": v("slate-line"),
        chalk: v("chalk"),
        chalk2: v("chalk2"),
        // Meaning.
        done: v("done"),
        red: v("red"),
        amber: v("amber"),
        blue: v("blue"),
        plum: v("plum"),
        teal: v("teal"),
      },
      fontFamily: {
        // Controls and items are sans; prose you read (agent replies, notes, documents) is serif.
        sans: [
          '"Hanken Grotesk Variable"',
          '"Hanken Grotesk"',
          "system-ui",
          "-apple-system",
          '"Segoe UI"',
          "sans-serif",
        ],
        serif: [
          '"Newsreader Variable"',
          "Newsreader",
          '"Iowan Old Style"',
          '"Palatino Linotype"',
          "Georgia",
          "serif",
        ],
        mono: ["ui-monospace", '"SF Mono"', "Menlo", "Consolas", "monospace"],
      },
      fontSize: {
        // One scale for both themes. [size, line height]
        micro: ["11px", "16px"],
        meta: ["12px", "16px"],
        ui: ["13.5px", "20px"],
        body: ["15px", "22px"],
        prose: ["16.5px", "26px"],
        title: ["17px", "24px"],
        heading: ["22px", "28px"],
        display: ["34px", "40px"],
      },
      spacing: {
        // Layout constants. Fixed so panels and rows never shift while data loads.
        row: "36px",
        bar: "48px",
        gutter: "20px",
        nav: "236px",
      },
      borderRadius: {
        DEFAULT: "5px",
        md: "7px",
        lg: "10px",
        xl: "12px",
        "2xl": "16px",
      },
      boxShadow: {
        pop: "var(--shadow)",
        float: "var(--shadow-float)",
      },
      transitionDuration: {
        // press and color: 80ms. menus and checks: 140ms. panels and sheets: 200ms.
        press: "80ms",
        quick: "140ms",
        pane: "200ms",
      },
      transitionTimingFunction: {
        snap: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      },
      screens: {
        // Phone layout is <= 640px; everything above is the desktop structure.
        desk: "641px",
        // Room for the agent and a side panel next to each other.
        wide: "1180px",
      },
    },
  },
  plugins: [],
} satisfies Config;
