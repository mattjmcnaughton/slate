# slate

A keyboard-first planner for your tasks and appointments. Type a line the way you would say it, and it lands on the right day, in the right project, and on your calendar. An assistant drafts changes, and nothing happens until you say so.

**[Request access at slate.mattjmcnaughton.com](https://slate.mattjmcnaughton.com/welcome#request)**

The hosted app is invite-only. Leave your name and email on its front page, and an invitation comes by email if there is room. Already invited? [Sign in](https://slate.mattjmcnaughton.com/auth/signin). To try slate without waiting, [run it locally](#try-it-locally): it comes up already signed in, with sample data.

![Slate's front page: the headline "Write it down. Slate puts it in its place.", a Request access button, and a box showing typed lines turned into dated, filed items](docs/screenshots/landing.png)

## What it does

- **Type tasks the way you think.** `Write the launch post fri 9am #Slate @deep-work p2` sets the due date, project, label, and priority as you type.
- **Today and Upcoming** show overdue work and the next three weeks, including future repeats of recurring tasks.
- **Projects with a list or a board**, grouped into areas, with target dates, progress, subtasks, and comments.
- **Recurring tasks** with Todoist-style rules such as `every tue` or `every! 3 days`.
- **Your calendar in step**: Slate keeps a calendar in sync over CalDAV, such as Fastmail.
- **Keyboard everywhere**: `C` to add, `J`/`K` to move, `G T` for Today, `Ctrl+K` for the command palette, `?` for every shortcut. Light and dark themes.
- **An assistant that drafts, you decide.** Slate, the assistant, sits in a column beside your lists (`Ctrl+J` shows or hides it). Ask it to triage, reschedule, or turn a screenshot into tasks. Its writes land as Pending changes you apply or dismiss; set to apply on its own, each change it makes is kept in Review with an Undo. AI clients such as Claude Code connect to the same tools over MCP at `/mcp`.

## Screenshots

**Today**, beside Slate, the assistant, which has drafted two tasks from a brain dump. Each waits for Apply or Dismiss.

![Today list beside the assistant column, with two drafted new tasks waiting to be applied](docs/screenshots/today.png)

**Quick add** turns one line of text into a scheduled, labeled task.

![Quick add parsing a due date, project, label, and priority](docs/screenshots/quick-add.png)

**Upcoming** groups the next three weeks by day, with upcoming repeats shown faintly.

![Upcoming: tasks grouped by day, with recurring tasks](docs/screenshots/upcoming.png)

**Projects** switch between a list and a board.

![Kitchen refresh project as a board with Backlog, Todo, In progress, and Done columns](docs/screenshots/project-board.png)

**Task detail** holds status, priority, subtasks, and comments.

![Task detail panel with status, priority, subtasks, and comments](docs/screenshots/task-detail.png)

**The command palette** (`Ctrl+K`) reaches every view and command, here in the dark theme.

![Command palette open in the dark theme](docs/screenshots/command-palette-dark.png)

## Try it locally

You need Python 3.12+, [uv](https://docs.astral.sh/uv/), [just](https://just.systems/), Node.js 20+, and [pnpm](https://pnpm.io/).

```sh
git clone https://github.com/mattjmcnaughton/slate.git
cd slate
uv sync --dev
(cd src/slate/web/frontend && pnpm install)
just dev
```

Open the URL the frontend dev server prints (usually http://localhost:5173). `just dev` uses in-memory storage, signs you in as a local dev user, and loads sample data, so nothing needs configuring. Use `just dev-be-sqlite` instead of `just dev-be` to keep data in `./data.db` between restarts. AI features run on each user's own OpenRouter or OpenAI-compatible key, added in Settings → Agents (the server needs `MODEL_KEY_ENCRYPTION_KEY`; see `.env.example`); everything else works without one.

The API runs at http://localhost:8000 (interactive docs at `/docs`), and the frontend dev server proxies `/api` to it. Run them separately with `just dev-be` and `just dev-fe`.

## Development

```sh
# Check formatting and linting (backend + frontend)
just fmt
just lint

# Fix formatting and linting
just fmt-fix
just lint-fix

# Run type checker
just typecheck

# Backend-only or frontend-only variants
just fmt-be
just lint-fe
```

## Testing

```sh
# Run unit tests (backend + frontend)
just test-unit

# Run all tests
just test-all

# Full pre-push check
just gate
```

## Deployment

```sh
# Build Docker image
docker build -t slate .

# Run container
docker run -p 8000:8000 slate
```

## Frontend

The React frontend lives in `src/slate/web/frontend/`. Run `just storybook` there to browse every screen, overlay, and component in light and dark themes, including empty and loading states. Storybook runs against an in-browser mock API, so it needs no backend. Its Foundations stories show the design tokens (color, type, spacing, motion), and its Revamp stories show the whole app on mock data: the lists with Slate's column beside them (docked, full window, closed, and the phone sheet), earlier conversations, the Triage queue, and the review queue.

## Architecture

See [docs/architecture.md](docs/architecture.md) for project structure and design decisions.

## API

See [docs/api.md](docs/api.md) for endpoint reference.

## License

[MIT](LICENSE)
