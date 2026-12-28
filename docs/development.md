# Development

## Prerequisites

- Python 3.12+
- [uv](https://docs.astral.sh/uv/)
- [just](https://just.systems/)
- [Docker](https://www.docker.com/) (for dependencies)
- [Node.js](https://nodejs.org/) 20+ and [pnpm](https://pnpm.io/) (for frontend)

## Setup

```sh
# Install backend dependencies
uv sync --dev

# Copy environment file
cp .env.example .env

# Install frontend dependencies (after scaffolding)
cd src/slate/web/frontend && pnpm install
```

## Frontend Scaffolding

The frontend is scaffolded separately using the `frontend-react` Copier template:

```sh
copier copy --trust path/to/templates/frontend-react src/slate/web/frontend
```

## Running Locally

```sh
# Start both dev servers
just dev

# Or start separately
just dev-be   # Backend at http://localhost:8000
just dev-fe   # Frontend dev server
```

The API will be available at `http://localhost:8000`. Interactive docs at `http://localhost:8000/docs`.

## Common Tasks

```sh
# Format and lint (backend + frontend)
just fmt-fix
just lint-fix

# Backend only
just fmt-fix-be
just lint-fix-be

# Frontend only
just fmt-fix-fe
just lint-fix-fe

# Type check
just typecheck

# Run tests
just test-unit
just test-all

# Full pre-push check
just gate

# Full check including integration and e2e
just gate-expensive
```

## Testing

Tests are organized by type:

- `tests/unit/` — fast, isolated tests
- `tests/integration/` — tests with real dependencies
- `tests/e2e/` — end-to-end tests

Use `@pytest.mark.external` for tests that hit external services. These run via `just test-external`.

## Docker

```sh
# Build image
docker build -t slate .

# Run container
docker run -p 8000:8000 slate
```

## Assistant and MCP

AI is bring-your-own-key (`services/model_keys.py`): each user saves an OpenRouter
key, or a key and base URL for any OpenAI-compatible API, in Settings → Agents. The
key is checked with the provider, then stored Fernet-encrypted under
`MODEL_KEY_ENCRYPTION_KEY`; the server has no key of its own. The chat agent and
voice memos use the signed-in user's key, and the background agents use the workspace
owner's. Without a key they are off and point to Settings. For local work without
a key, run `AGENT_MODEL=stub just dev-be` for a deterministic model that never
leaves the process (refused on a public HTTPS origin). Turn the assistant on in Settings.
MCP is at `http://localhost:8000/mcp` with an MCP key; see
[technical/mcp-clients.md](technical/mcp-clients.md). After changing routes, run
`uv run python scripts/api_docs.py` to regenerate `docs/api.md`.

## Calendars

Settings → Calendars connects Fastmail (or any CalDAV server) with a username and app
password. The app password is stored Fernet-encrypted under `MODEL_KEY_ENCRYPTION_KEY`
and is never returned or logged. Events are read live while the calendar is open and
never stored.

Turning on "Sync Slate's items" gives the account a calendar named "Slate" (made with
MKCALENDAR if missing) and syncs it both ways (`sync` in `services/calendars.py`):

- Each open item with a date, a time, and a duration is an event with UID
  `slate-<item id>`.
- Where an item and its event differ, the one edited last wins: the event's
  LAST-MODIFIED (else DTSTAMP) against the item's `updated_at`.
- An event deleted on the calendar clears its item's time and keeps the item.
  `synced_uids` and `synced_at` on the account tell that apart from an item never
  put there. Slate only deletes `slate-` events it put there itself.
- A new event added there becomes an item, and Slate's own event replaces it.
  Repeating events there are left alone.
- An item's `location` is the event's LOCATION, both ways. An appointment's event
  description names its people ("With Sam, Jo") and is written one way; other items
  leave the description as the calendar has it. A done appointment keeps its event,
  since it happened; a canceled one, or any other closed item, loses it.

`CalendarSync` runs a sync a few seconds after a write, when a check finds the Slate
calendar changed, and on Sync now (`POST /api/calendar/sync`, the calendar's sync
button and the "Sync calendar now" command). The check asks the server for the
calendar's change tag (getctag, else sync-token) using the account kept in memory
from the last sync, so it reads no database and Neon can sleep. It runs every 10
minutes on the server, and every minute from a calendar view that is open in a
visible tab (`POST /api/calendar/check`, which reads only the session cookie and is
kept out of the write middleware that would otherwise start a sync). A sync runs once
at startup to fill that memory, and syncs take turns under one lock.

The calendar views and sync code talk only to the `CalendarProvider` interface in
`services/calendar_provider.py`: list or create calendars, read events in a range,
create, change, or delete one event, and read a calendar's change tag. CalDAV
(`services/caldav.py`) is the one implementation. To add a provider, implement the
interface, return it from `open_provider` for a new `CalendarAccount.provider` value,
and add its connect route and sign-in form in Settings.

The calendar's Done row shows what was finished each day, by the day it was
finished in the workspace's zone (`finished_by_day` in `services/agenda.py`, returned
as `done` on each `/api/agenda` day). It reads `completed` and `completed_run`
activity, so runs of repeating items and habits count; an item reopened since drops
out. A finished block is drawn faded where it was scheduled when that was the same
day. On the phone the row is one line until tapped.

`slate.fakes.calendar` is a working fake CalDAV server with Basic auth, MKCALENDAR,
and getctag. The
integration tests run against it in process. To use it by hand:

```bash
uv run python -m slate.fakes.calendar          # http://localhost:5232
```

Then in Settings → Calendars add server `http://localhost:5232/dav/`, username
`matt@fastmail.test`, app password `fake-app-password`.

## Deploying to the Box

`amp boxes deploy` (target saved in `.amp/box-deploy.json`) builds with
`scripts/box-build.sh` and waits only seconds for the port. Migrations run at
startup, before the port opens, so a release with new migrations against a cold
Neon database can miss that wait. The deploy then rolls back to the previous release,
which cannot start on the already-migrated schema. If that happens, deploy again:
the migrations are done, so the second start is fast.

