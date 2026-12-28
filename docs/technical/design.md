# Slate technical design (v1)

Slate is a multi-user task manager that replaces Linear (areas, projects,
status workflow, boards) and Todoist (daily and repeating tasks, natural-language
quick add). Product scope: https://ampcode.com/artifacts/personal-task-manager-v1-scope-9596d145-01a4-41c3-a27a-c3e1c109be05

## Domain

- **Area**: a part of life (Home, Health, Work). Has a name, color, and order.
- **Project**: belongs to an area (optional). Status `planned | active | paused |
  done | canceled`, optional `target_date`, description. Progress counts
  non-repeating, non-canceled tasks: done / total.
- **Ids**: every record's id is a UUID (v7, so ids sort in creation order).
  URLs and the API use only these; integer ids do not exist.
- **Workspace**: owns every area, project, label, and task. Each user has exactly
  one, created at first sign-in; nothing is shared across workspaces.
- **Task**: also has a per-workspace `number`, shown as `SLT-<number>` (each
  workspace starts at SLT-1); it never changes when the task moves. Belongs to a project, or directly to an area, or to neither (shown under No project in All items).
  Optional `parent_id` for subtasks, one level deep; subtasks cannot repeat.
  - `status`: `backlog | todo | in_progress | done | canceled`
  - `priority`: 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear's order)
  - `due_date` (local date) and optional `due_time` (local wall time): the day the
    owner plans to work on it. Today, Upcoming, Overdue, and the calendar follow it.
  - `deadline` (local date, optional): the last day it can be done. No view follows
    it; an open item shows it as a flag with the days left, red once it has passed.
    Quick add reads `by fri` as the deadline (`due fri`, `due by fri`, and a date
    with a time stay the due date). Agents set it with `save_tasks` and filter on it
    with `find_tasks`' `deadline_before`. The morning plan is told each deadline and
    never moves an item past one. Finishing a run of a repeating item clears it.
  - optional recurrence: `recurrence_rrule`, `recurrence_mode`
    (`fixed | after_completion`), `recurrence_dtstart`, `recurrence_text`,
    and `completed_runs`
  - labels, comments, an activity log
  - `needs_triage`: Triage is the one intake. `TaskService.create` sets it on every
    new top-level item with no project and no area (quick add, capture, REST, MCP,
    agents), and clears it otherwise. The item waits in the Triage queue (`/triage`;
    `/inbox` and `/notes` land there) until it is marked triaged.
  - `habit`: a routine. A repeating habit's missed runs lapse instead of staying
    overdue, and done runs build a streak.
  - `appointment`: happens at a fixed time, somewhere, often with other people, such
    as a haircut. `location` is where, and `people` lists who, as plain names (never
    invited or emailed). Given a time and no duration it gets 60 minutes, so it is
    always a block: free/busy counts it busy, it syncs to the Slate calendar, and
    neither the morning plan, the Triage agent, nor the calendar's Plan moves it.
    It is checked off afterward like any task; a price goes in the description.
    Quick add marks one with `/appt`.
- **Label**: name and color.

Everything is meant to be done: there are no reference notes and no custom item
types. Migration `0022_triage_and_habits` turned notes into tasks that need triage,
items of a lapsing type into habits, and items of any other custom type into a label
named after it.
- **Settings**: per workspace; `timezone` (default `America/New_York`). All dates are
  local to this zone. Timestamps (`created_at`, etc.) are stored in UTC.

## Trash and export

Deleting a task is a soft delete: `tasks.deleted_at` is stamped on the task and its
subtasks, and every read (lists, the agenda, reminders, calendar sync,
the agents) leaves stamped rows out. `TaskFilter(trashed=True)` is the one way in.

- The Trash keeps an item `TRASH_DAYS` (30). Comments, history, and labels stay, so a
  restore puts everything back. Calendar
  sync removes a trashed block from the Slate calendar and puts it back after a restore.
- Restoring a task restores the subtasks stamped with the same instant. A subtask
  deleted on its own is listed on its own, and can be restored once its parent is live.
- Nothing wakes the database to empty the Trash: expired rows are deleted for good when
  another task is deleted or the Trash is read.
- `GET /api/export` (`services/export.py`) returns everything the owner wrote as one
  JSON document, including closed and trashed tasks. It leaves out keys, calendar
  passwords, push devices, the assistant conversation, and Pending changes. A REST key
  can call it, so a script can keep backups.

## Repeating tasks

A repeating task is one row that rolls forward; it never reaches `done` until
its series ends.

- Completing it logs a `completed_run` activity, increments `completed_runs`,
  and moves `due_date` to `scheduling.next_due(...)`. For fixed rules that is the
  first occurrence after both the old due date and today; missed runs are not
  replayed. For after-completion rules it is completion date + interval.
- When `next_due` returns None (UNTIL or COUNT reached), the task becomes `done`.
- Setting a date on a repeating task, by quick pick or typed date, moves only
  this run. Only a new repeat rule changes the schedule.
- Upcoming shows later runs of fixed rules as ghost items
  (`scheduling.occurrences`). After-completion rules show only their next run.
- Repeating tasks are excluded from project progress and are shown in a
  separate "Recurring" lane on boards.

## Architecture

FastAPI backend in `src/slate`, React frontend in `src/slate/web/frontend`,
built to `dist/` and served by FastAPI in production.

Layering: `routers -> controllers -> services -> repositories`.

- `scheduling/`: pure natural-language parsing and recurrence math. No I/O; all
  functions take `now`/`today` explicitly. Public API in `scheduling/__init__.py`.
- `domain.py`: plain dataclasses for entities, independent of SQLAlchemy.
- `repositories/`: a `UnitOfWork` protocol exposing one repository per aggregate,
  with two implementations:
  - `repositories/sql.py`: SQLAlchemy async; portable column types only, so it
    runs on SQLite and Postgres.
  - `repositories/memory.py`: an in-memory fake with the same behavior.
  A shared contract test suite runs against both (and against Postgres when
  `TEST_POSTGRES_URL` is set), which keeps the fake honest.
- `services/`: business rules (completion and recurrence, agenda building, and
  the assistant tools). Services depend on the `UnitOfWork` and a `Clock`, never on
  globals.
- `deps.py`: the composition root. FastAPI dependencies resolve the clock,
  unit of work, and authenticator from the app's `Container`, which tests and
  dev mode build with fakes.

### Dependency injection and fakes

`create_app(container)` takes a `Container` with:

- `clock`: `SystemClock` in production, `FixedClock` in tests and seeded dev.
- `uow_factory`: SQL or memory.
- `authenticator`: `SessionAuthenticator` (OIDC sign-in with Auth0) in production,
  `DevAuthenticator` (always signed in as a fake user) locally.

No mocks: tests use the memory repositories, the fixed clock, and the dev
authenticator, or the real SQL repositories on a temp SQLite file.

### Local development

`just dev` runs the backend with `SLATE_STORAGE=memory`, `SLATE_AUTH=dev`, and
`SLATE_SEED=demo`, which loads rich sample data (`seed.py`) relative to today:
areas, projects with target dates, items in Triage and items with no project, daily and weekly repeating
tasks, overdue and upcoming tasks, subtasks, labels, comments, and activity.
`just dev-sqlite` persists to `./data.db` instead.

## Database

Postgres in production (Neon, `DATABASE_URL=postgresql+asyncpg://...?ssl=verify-full`,
with `PGSSLROOTCERT` pointing at a CA bundle). SQLite (`sqlite+aiosqlite:///...`)
remains the local default when `DATABASE_URL` is unset.

Every entity table has an integer `id` (primary and foreign keys, API paths)
and a unique `uuid` (`uuid4`, set when the entity is created). URLs in the web
app use the uuid, as in `/projects/<uuid>` and `/areas/<uuid>`.
Alembic migrations use `render_as_batch=True` so they run on SQLite. In
production the app runs migrations on startup.

## HTTP API

JSON under `/api`. Full schema at `/docs` (OpenAPI). Authentication: the browser
uses a signed session cookie set after OIDC sign-in (Auth0); agents and scripts send
`Authorization: Bearer <key>` with an API key the user created in Settings. Every
id in a path or body is a UUID; another workspace's id answers 404 like a missing one.

| Method and path | Purpose |
| --- | --- |
| `GET /api/me` | Current user |
| `GET/PATCH /api/settings` | Time zone (PATCH needs a browser session) |
| `GET/POST /api/api-keys`, `DELETE /api/api-keys/{id}` | The caller's API keys; browser session only |
| `GET/POST /api/areas`, `PATCH/DELETE /api/areas/{id}` | Areas |
| `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/{id}` | Projects, with progress |
| `GET/POST /api/labels`, `PATCH/DELETE /api/labels/{id}` | Labels |
| `GET /api/tasks` | Filter: `project_id`, `area_id`, `inbox`, `top_level`, `parent_id`, `status` (repeatable), `priority`, `label_id`, `due_before`, `due_after`, `q`, `include_closed`; sort: `sort=due\|priority\|created\|updated`, `order=asc\|desc` |
| `POST /api/tasks` | Create from fields; `due_string` and `repeat_string` are parsed server-side |
| `POST /api/tasks/quick-add` | Create from one natural-language line |
| `GET/PATCH/DELETE /api/tasks/{ref}` | `ref` is the task's UUID or its key, such as `SLT-42`. DELETE moves it to the Trash |
| `GET /api/trash`, `POST /api/trash/{ref}/restore`, `DELETE /api/trash/{ref}` | Deleted tasks, kept 30 days: list, restore, delete for good |
| `GET /api/export` | Everything the owner wrote, as one JSON download |
| `POST /api/tasks/{ref}/complete`, `POST /api/tasks/{ref}/reopen` | Completion rolls repeating tasks forward |
| `GET/POST /api/tasks/{ref}/comments`, `PATCH/DELETE /api/comments/{id}` | Comments |
| `GET /api/tasks/{ref}/activity` | Activity log |
| `GET /api/agenda?start=&end=` | Today/Upcoming: tasks by day, overdue first, with ghost runs |
| `POST /api/parse` | Live quick-add preview: parsed fields and highlight tokens |

## Users

Sign-in upserts a row in `users` keyed by the provider's `(issuer, subject)`, and
the first sign-in creates that user's workspace. An identity may sign in when its
subject is in `SLATE_ALLOWED_USER_IDS` or its verified email is in
`SLATE_ALLOWED_EMAILS`; a refused sign-in shows the subject to add. Matching an
email never links a new identity to an existing account. Turn off sign-ups in
Auth0 as well.

Isolation is enforced twice: every repository query filters on the request's
workspace, and every reference between owned rows is a composite foreign key on
`(id, workspace_id)`, so the database refuses a link across workspaces.

API keys (`api_keys`) belong to a user and act in that user's workspace. Only the
SHA-256 digest is stored; the key is shown once. Each request re-checks the key,
so revoking is immediate. A key's `kind` is `rest` (works on `/api`) or `mcp`
(works only on `/mcp`, refused by `/api`), so an agent given an MCP key cannot drop
to REST around the Agent mode. Keys cannot manage keys or change settings.

## Agent access

The sidebar assistant and MCP clients share one tool catalog; see
[TDD 01](../tdds/01-agent-access.md) and [MCP client setup](mcp-clients.md).
Each user has several conversations with the assistant, kept until archived; a
message sent without naming one continues the newest if it was active in the last
2 hours (`slate/conversations.py`).

## Deployment

The `slate` deployment on the Amp Box `mattjmcnaughton/apps`, public at
https://slate.mattjmcnaughton.com. The build bundles a relocatable CPython
(python-build-standalone via `uv python install`) and the installed packages,
because Boxes do not guarantee a Python runtime. `.box/run.sh` sets
`PGSSLROOTCERT` to the bundled certifi CA file.

| Piece | Where |
| --- | --- |
| Database | Neon project `slate` (`dark-meadow-34017316`), database `slate`, role `slate_owner`. The app runs migrations at startup. |
| Sign-in | Auth0 application `slate`, callbacks `https://slate.mattjmcnaughton.com/auth/callback` and `https://slate--mattjmcnaughton.onamp.dev/auth/callback`. |
| Plain env (`.amp/box.yaml`) | `SLATE_AUTH=oidc`, `OIDC_ISSUER` (exactly as discovery reports it, with the trailing `/`), `SLATE_PUBLIC_URL`. |
| Secrets | `MODEL_KEY_ENCRYPTION_KEY` (Fernet key for users' own AI keys; the server holds no AI key), `VAPID_PRIVATE_KEY` (Web Push; see Reminders), `DATABASE_URL`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `APP_SESSION_SECRET` (32+ chars), `SLATE_ALLOWED_USER_IDS` and `SLATE_ALLOWED_EMAILS` (comma-separated). Stored as `KEY='value'` lines in `secrets.env` in the deployment's data directory (copied with `amp boxes cp`, mode 600), which `.box/run.sh` loads; Amp deployment secrets work too. |

Deploy pushed code with `amp boxes deploy --domain slate.mattjmcnaughton.com`.
Check it with `curl -s https://slate.mattjmcnaughton.com/readyz` and confirm
`/api/tasks` returns 401 without credentials. `/readyz` queries the database, so
point any uptime monitor at `/healthz` instead: polling `/readyz` would keep Neon
awake.

## Opening without the network

Three things make Slate open at once, and none of them reads the database:

- **Compressed answers.** `GZipMiddleware` is the outermost middleware, so pages, the
  app's script, JSON, and MCP answers are gzipped. Event streams are left alone, so the
  assistant's reply arrives as it is written.
- **The shell on the device.** The service worker is registered on every production
  load. It keeps the page and the hashed files under `/assets/` (the oldest are dropped
  past 80). A page load asks the server first, so a release shows at once, and uses the
  kept copy when the server has not answered in 3 seconds or the device is offline.
  Nothing under `/api` (or any other server path) is kept or answered by it.
- **The lists as last shown.** `lib/persist.ts` writes the list queries (items, agenda,
  projects, areas, labels, types, Review, settings) to `localStorage` and restores them
  before the first render, so a list opens on what it last showed while it asks the
  server. Single items, comments, history, the conversation, and keys are not kept. The
  copy is dropped by a new build (`__BUILD__`), after 7 days, on sign-out, on a 401, and
  when `/api/me` answers as someone else.

**Adding does not wait for the server either.** A line added by hand (the list's add
line, the composer's Add, a subtask) goes into an outbox in `localStorage`
(`lib/outbox.ts`) and is sent at once, so the box clears immediately. A line the server
cannot be reached for stays in the outbox and is sent again after 2, 5, 15, then every
60 seconds, when the browser comes back online, when the server answers any other
request, when the page is looked at again, and when Slate is next opened. Each line
carries the id its item will have, and `POST /api/tasks/quick-add` saves an id once: a
repeat answers with the item the first try made, and 409 if that item has since been
deleted. The same request carries the list's day (`due_today`) and whether it is the
Triage queue (`needs_triage`), so one add is one request. Waiting lines show at the head
of the list (`Waiting.tsx`) once they have waited 400 ms or the server could not be
reached; a line the server refuses stays there with Edit and Discard. Lines are sent and
shown only while the person who typed them is signed in, and survive signing out.

Other writes still need the server: an edit made offline is shown, fails, and is put
back.

## Background agents

`services/background.py`. Each agent runs per workspace on the trigger the owner
picks for it in Settings → Agents:

- `save` (the default): shortly after the owner's writes stop (debounced,
  `background_debounce`, 20 seconds). The gardener waits `settle_debounce` (2
  minutes) instead, in a loop of its own, so a burst of edits settles and Triage
  goes first. Both are under Neon's 5 idle minutes, so the database is still awake
  from the write: neither adds a wake-up.
- `schedule`: once a day at an hour in the workspace time zone. The runner keeps
  the schedule in memory (loaded once at startup, refreshed when the owner changes
  an agent) and sleeps until the next due run, so nothing reads the database
  between runs and idle Neon can sleep. A run missed while Slate was down happens
  at the next startup. An in-process timer was chosen over polling the database,
  which would keep Neon awake, and over an outside cron calling an endpoint, which
  needs another secret and service for one process that is always up.

The agents:

- `duplicates`: no model call. Titles that say the same thing (case, punctuation,
  and filler words ignored) become a `merge_tasks` change: the newer item is
  canceled, its labels move to the older one, and both get a linking comment.
- `triage`: one model call per run for every new item in Triage (a run never sees
  more than a bulk add's 25), given the owner's How I work and the area
  and project descriptions. Suggests a clearer title, a project or area, labels,
  priority, and a date. For a capture whose title and text run to at least 15 words
  and whose text is at most 4,000 characters (a rewrite replaces the whole text, so
  the model must have read all of it), it gets the full text and may also give a
  structured Markdown body: a one-sentence summary, the points grouped under
  headings, keeping every point and adding none. Each suggestion also marks the item
  triaged, so it waits in
  Review in auto mode too (only autonomous applies it). It never touches items that
  are not in Triage. A call that fails leaves the items for the next run.
- `gardener`: checks items against How I work and the area and project descriptions,
  and fixes titles, homes (project or area), and labels, with one model call per run
  of at most 30 items. It runs after every write burst and decides for itself,
  without the model, whether to look: it reads items added or changed since its last
  run, and after a change to the rules (How I work, its own instructions, an area,
  project, or label, kept as a fingerprint) it also checks every item once, by
  number, a batch per run. It leaves alone items in Triage, items any agent's
  proposal waits on, items an agent changed last (so it never second-guesses an
  accepted Triage shape), and items it already asked about until they change. Moves
  and labels apply in auto mode; a rename waits. While 10 of its proposals wait in
  Review it skips its run with no model call (`skipped: "review_full"`), and what
  changed stays marked. It replaced `categorize`: migration
  `0027_gardener` turns it on wherever categorize was on, in
  `auto` where categorize was `auto` or `autonomous`.
- `cleanup` is gone: it rewrote free text, and raw captures now all arrive in Triage,
  which restructures them. Migration `0029_cleanup_into_triage` turns triage on
  wherever cleanup was on, in triage's own mode, and adds cleanup's instructions to
  triage's. Long items edited after triage are no longer rewritten.

**Bulk adds are left alone.** When more than 25 items were created since an
agent's last run, such as a copy from Todoist or Linear over MCP, the agent records
a run without looking at them: no model calls, nothing in Review. The owner sorts
them later with the assistant or an MCP client, and items added after that are
handled as usual. On-save runs wait until writes stop for `background_debounce`,
so a copy is one run.

Model agents run on the workspace owner's own AI key, and are off until they save
one. Spend limits live on that key, so Slate does not count calls.

Each agent has a switch (`enabled`, in the same workspace `background_agents` JSON).
Agents start off: a new workspace runs none until its owner turns one on, in the
setup steps or in Settings. Workspaces from before that rule keep the agents they had
on (migration `0023_background_agents_start_off`). An agent that is off never runs: not after a save, not at
its hour, not on Run now (`skipped: "off"`), and a run in flight when it is turned
off drops what the model answered. Its mode and schedule are kept, and turning it
back on does not make up missed scheduled runs. Turning the chat agent off does not
turn these off; with a saved key, the ones that are on still send saved items to
the provider.

Modes per agent (the same JSON, with `trigger` and `hour`):
`propose` (Pending changes, the default), `auto` (applies everything except merges,
triage shapes, and gardener renames), `autonomous` (applies
everything).

Every agent that asks the model takes instructions of its own (`instructions`, in
the same JSON), read with How I work on each run. Rules belong in How I work; area
and project descriptions say what belongs in each, since agents and imports can write
descriptions and the sidebar and MCP clients treat them as data.
A change an agent applies itself is stored as an applied Pending change with its
reason, before/after `changes`, and an `undo` recipe; `POST
/api/pending-changes/{id}/undo` runs it once (status `undone`). A proposal keeps the
same recipe as `revert`, so a change the owner applies can be undone too. Applying a
proposed rewrite of an item's title or text answers 409 when the owner has edited
those words since, instead of replacing the edit.

A run records only its own state (`last_run_at`, the day's calls, its cursor) and
reads the agent's mode again after the model answers, so a mode or schedule the
owner changes during a model call is neither ignored nor written back.

Voice memos: `POST /api/agent/transcribe` sends the audio to
the user's speech-to-text model on their own key and returns text;
the audio is never stored.

## Reminders

`services/reminders.py`, `services/push.py`. An open item with a due date and a due
time notifies the workspace owner at that time over Web Push, on every device they
turned reminders on for (Settings → General). Repeating items remind at each run;
habits remind daily even when Slate is not opened, since the next run
is worked out without waiting for a read to roll the habit forward. Tapping a
reminder opens Today.

- **The database sleeps between reminders.** `ReminderRunner` keeps each
  workspace's next reminder time in memory and sleeps until it, as the scheduled
  background agents do and as koach does (koach ADR 0018). It reads the database
  only when a reminder is due, and a few seconds after a write (while Neon is still
  awake from it), because the write may have moved a timed item. Neon suspends after
  5 idle minutes at 0.25 CU, so each wake costs about $0.002 on the Launch plan:
  five reminders a day outside Slate use is about $0.30 a month. Polling every 5
  minutes would never let it suspend (about $19 a month) and still send late.
- **Once each.** A send is claimed in `reminder_sends` (unique per item and
  instant) before it goes out, so a restart or a second process during a deploy
  never repeats it. A reminder more than 2 hours late (after downtime) is dropped.
- **Devices** (`push_devices`) belong to a person and are keyed by endpoint, at most
  10 per person. Endpoints must be HTTPS on Apple's, Google's, Mozilla's, or
  Microsoft's push service. Endpoints and keys never reach a log. iOS can drop a
  subscription silently, so the app checks its subscription on every launch and
  return to the foreground, and sends it to the server once a day or when it
  changes. The browser remembers which account turned reminders on: Turn off stays
  off, signing out removes the device, and another account on the same browser gets
  nothing until it turns reminders on itself. On iPhone, push works only from the
  Home Screen app.
- **Failures.** A send that fails is tried again after 30 seconds, doubling, six
  times, then left until the next write. It is never retried at once, and never for
  ever: either would keep Neon awake.
- **Writes outside REST.** An MCP tool write and the end of a chat reply wake the
  reminder, calendar, and background runners themselves, since the middleware that
  does it for REST writes does not see them (or sees them too early).
- **Sender.** Hand-written over `httpx` and `cryptography`, ported from koach and
  aleph: VAPID ES256 and RFC 8291 `aes128gcm`, tested against the RFC's Appendix A.
  One try, no redirects; 404 or 410 forgets the device. `VAPID_PRIVATE_KEY` (make
  one with `python -m slate.services.push`) turns it on; without it, Settings shows
  that reminders are not set up and nothing is sent. Changing the key orphans every
  subscription, so keep it.
- **Service worker.** `public/sw.js`, served with `Cache-Control: no-cache`. It
  shows notifications and opens Slate on a tap, and keeps the app's shell (see Opening
  without the network).
