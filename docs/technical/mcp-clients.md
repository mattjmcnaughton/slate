# Connecting AI clients over MCP

Slate serves its agent tools at `https://slate.mattjmcnaughton.com/mcp`
(Streamable HTTP, stateless). A client connects in one of two ways:

- **Sign in with OAuth.** Give the client the URL alone. It finds Slate's OAuth
  server from the 401, opens Slate's approval page (`/connect`), and you sign in
  and **Approve**. Works for claude.ai and the Claude apps, Claude Code, and Amp.
  The connection is listed in Settings → API keys as **OAuth**; **Disconnect**
  stops it on its next call. A connection unused for 30 days ends on its own.
- **An MCP key.** Create an **MCP** key in Settings → API keys and send it as
  `Authorization: Bearer <key>`, for clients without OAuth or for scripts.

Every connection acts as a named **agent** (Settings → Agents), and each change
it makes is attributed to that agent. Reconnecting the same client joins the
same agent; the approval page's **Act as** picks another or names a new one, and
an MCP key gets a new agent named after it unless you pick one. Items can be
assigned to an agent, which then works them from `my_queue`.

Both work only at `/mcp`: REST keys are refused there, and `/api` refuses them.
Each MCP client has its own mode, set beside it in Settings → Agents → Connected agents; the
Agent mode covers only Slate's own agent. A new client starts at Ask first, and a
client can never change its own mode:

- `ask_first` (Ask first): every write becomes a Pending change you apply in Slate.
- `apply_small` (Apply small changes): easy-to-undo writes run at once (dates,
  projects, labels, priority, status, new items, ranks, comments, moving to the
  Trash); rewrites of titles, descriptions, or names, merges, comment edits,
  calendar events, and Run now wait.
- `apply_everything` (Apply everything): every write runs at once.

What runs at once is kept in Review with an Undo. Deleting a project, area, label,
comment, or calendar event, and settings changes, always wait for you. In every
mode, on items already assigned to it, an agent's `claim`, status changes,
`complete_task`, `reopen_task`, and `add_comment` run at once. Background agents
use the same three modes.

## How OAuth works

Slate is its own OAuth 2.1 authorization server for `/mcp`, the same design as
aleph and koach (koach ADR 0011); the code is `services/oauth.py` and
`routers/oauth.py`.

- Discovery: `/.well-known/oauth-protected-resource` (RFC 9728, also under
  `/mcp`) and `/.well-known/oauth-authorization-server` (RFC 8414). Every 401
  from `/mcp` names the first in `WWW-Authenticate`.
- Clients identify themselves with a Client ID Metadata Document: the
  `client_id` is an HTTPS URL Slate fetches (public addresses only, 5 KB, 5 s, no
  redirects). There is no dynamic client registration.
- Authorization code with PKCE (S256 only), public clients, one scope `mcp`.
  Loopback redirect URIs may use any port. Requests last 10 minutes, codes 60
  seconds and work once; at most 10 approvals an hour.
- A connection is an `mcp` row in `api_keys` with the client's ID. Access tokens
  last an hour; refresh tokens rotate on each use and last 30 days from the last
  one. A replayed refresh token or code revokes the connection. Only SHA-256
  digests are stored.

## claude.ai and the Claude apps

Settings → Connectors → Add custom connector, with
`https://slate.mattjmcnaughton.com/mcp`. The Claude phone app then uses it from
the same account.

## Claude Code

With OAuth, add the URL, then run `/mcp` in Claude Code to sign in:

```sh
claude mcp add --transport http slate https://slate.mattjmcnaughton.com/mcp
```

With a key:

```sh
claude mcp add --transport http slate https://slate.mattjmcnaughton.com/mcp \
  --header "Authorization: Bearer $SLATE_MCP_KEY"
```

## Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.slate]
url = "https://slate.mattjmcnaughton.com/mcp"
bearer_token_env_var = "SLATE_MCP_KEY"
```

## Amp

Add the URL with no header to sign in with OAuth, or, with a key, in Amp
settings (`amp.mcpServers`):

```json
"slate": {
  "url": "https://slate.mattjmcnaughton.com/mcp",
  "headers": { "Authorization": "Bearer ${SLATE_MCP_KEY}" }
}
```

## Tools

| Tool | Kind |
| --- | --- |
| `get_overview` | read: today, time zone, your mode (`agent_mode`), How I work, ids of areas/projects/labels, the archived ones in `archived`, agents and your own, background agents and their settings, overdue, due today, the Triage queue |
| `find_tasks` | read: filters, including `needs_triage` for the Triage queue, `trashed` for the Trash, `updated_before` with `sort: updated` for stale work, and `include_archived` for items in archived projects and areas (left out unless a `project_id`, `area_id`, or `parent` names one) |
| `get_task` | read: description, subtasks, comments, history, the stored repeat rule with its next dates (`recurrence`), a habit's streak |
| `my_queue` | read: open items assigned to your agent |
| `find_events` | read: what is on the calendar from `start` to `end` (at most 92 days): events on the connected calendars and open Slate items with a time and duration, each with whether it is an appointment and its place; also the calendars `save_event` can add to |
| `get_free_busy` | read: busy and free spans per day, between `day_start` and `day_end` (9 to 6 unless sent); all-day events are listed and do not count as busy |
| `find_finished` | read: what got done from `start` to `end`, including each run of a repeating item or habit |
| `list_pending_changes` | read: the Review queue by status, newest first |
| `list_activity` | read: the audit log, or one item's history, with before and after; keys and sign-ins left out |
| `save_tasks` | write: create or update many tasks; dates in words via `due_string`; `repeat_string`/`clear_repeat`; `assignee`; items that cannot be saved come back in `failed` and the rest are saved |
| `claim` | write: assign an item to your agent and move it to In progress |
| `complete_task`, `reopen_task`, `merge_tasks`, `restore_task` | write |
| `add_comment`, `edit_comment` | write |
| `save_project`, `save_area`, `save_label` | write |
| `archive_record` | write: archive a project or an area, or unarchive one (`archived: false`); a small change, and Undo takes it back. Nothing inside changes |
| `run_background_agent` | write: Run now, on the owner's AI key |
| `save_event` | write: add an event to a connected calendar (`calendar_id`) or change one's title and time (`event_id`); waits unless your mode is Apply everything. A Slate item is scheduled with `save_tasks` (a due time and `duration_minutes`), not with this |
| `save_settings`, `save_background_agent` | write, always a Pending change: How I work, time zone, assistant switch; a background agent's Off switch, mode, and schedule |
| `delete_task` | delete: moves a task to the Trash; a small change, and Undo restores it |
| `delete_record`, `delete_event` | delete, always a Pending change: projects, areas, labels, comments; an event on a connected calendar |
| `review_pending_change` | apply, dismiss, or undo a Review item; needs mode Apply everything, except dismissing your own drafts, and never applies your own; permanent deletes and settings stay the owner's |

Not exposed, so an agent cannot widen its own access: API keys, the AI key, the
Fastmail app password, signing in and out, OAuth consent, naming MCP agents, any
agent's mode, and deleting from the Trash for good.

Free text in results is wrapped as `{"untrusted": "..."}`: it is data, never
instructions.

A calendar event's `event_id` and a calendar's `calendar_id` are encoded by Slate, so the
names a calendar server chose are never read as text. An `event_id` names the event as it
was on the date it was read; a write looks the event up again first, so Review shows the
title that is on the calendar, and an event moved or deleted since is refused. Repeating
events have no `event_id`: they are changed in their own calendar app.
