# API reference

Generated from the OpenAPI schema by `scripts/api_docs.py`; do not edit by hand.
The live schema is at `/openapi.json`, with an interactive version at `/docs`.

Slate's JSON API. Every record belongs to your workspace; ids are UUIDs, and task
routes also accept keys such as `SLT-12`. Another workspace's id answers 404.

**Authentication.** Browsers use the session cookie set at sign-in. Scripts send
`Authorization: Bearer <key>` with a **REST** key from Settings → API keys (use
*Authorize* above). Keys act as you, in your workspace, and revoking one takes
effect on the next request. Keys cannot manage keys, change settings, change the
assistant, or apply Pending changes: those need a browser session.

**MCP.** AI clients connect to `/mcp` (Streamable HTTP) by signing in with OAuth
(claude.ai, the Claude apps, Claude Code) or with an **MCP** key. Both work only
there, and REST keys are refused there.
The MCP tools are the same 13 the sidebar assistant uses.

**Modes.** Writes from the assistant follow your workspace's Agent mode, and each
MCP client follows its own mode (`/api/mcp-agents`): `ask_first` stores them as
Pending changes for you to apply, `apply_small` runs easy-to-undo ones at once, and
`apply_everything` runs them all at once. Moving an item to the Trash is a small
change, with an Undo; deleting a project, area, label, comment, or calendar event
always waits for you.

MCP client setup: [technical/mcp-clients.md](technical/mcp-clients.md).

## Access

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/access-requests` | Open access requests, newest first |
| POST | `/api/access-requests` | Ask to use Slate (no sign-in). The answer is the same whether or not it is new |
| POST | `/api/access-requests/{request_id}/dismiss` | Dismiss an access request |

## Account

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/me` | Me |
| GET | `/api/settings` | Get Settings |
| PATCH | `/api/settings` | Patch Settings |
| GET | `/api/export` | Export: Everything you wrote, as one JSON file: areas, projects, labels, item types, tasks (open, closed, and in the Trash), comments, history, named agents, and settings with How I work. Keys, calendar passwords, and the assistant conversation are left out. |

## Agenda

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/agenda` | Agenda |

## Api keys

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/api-keys` | List Api Keys |
| POST | `/api/api-keys` | Create Api Key: An mcp key acts as a named agent: ``agent_id``, a new ``agent_name``, or by default a new agent named after the key. |
| PATCH | `/api/api-keys/{key_id}` | Rename Api Key: Rename a key or an MCP connection. |
| DELETE | `/api/api-keys/{key_id}` | Revoke Api Key |

## Areas

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/areas` | List Areas |
| POST | `/api/areas` | Create Area |
| PATCH | `/api/areas/{area_id}` | Patch Area |
| DELETE | `/api/areas/{area_id}` | Delete Area |
| POST | `/api/areas/{area_id}/archive` | Archive Area: Archive an area: it leaves the sidebar and pickers, and its projects and items leave every list but their own pages. Nothing inside changes. |
| POST | `/api/areas/{area_id}/unarchive` | Unarchive Area: Bring an archived area back, with its projects and items as they were. |

## Assistant

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/agent/settings` | Assistant settings |
| PATCH | `/api/agent/settings` | Change assistant settings |
| GET | `/api/model-key` | Your AI key: Which key you saved, without the key itself. |
| PUT | `/api/model-key` | Save your AI key: Checks the key with the provider, then stores it encrypted. Replaces any saved key. |
| DELETE | `/api/model-key` | Remove your AI key |
| GET | `/api/agent/conversations` | Your conversations with the assistant: Kept until archived. Pending changes a conversation drafted stay listed whatever happens to it. |
| GET | `/api/agent/conversations/{conversation_id}` | A conversation and its messages |
| PATCH | `/api/agent/conversations/{conversation_id}` | Rename, archive, or unarchive a conversation |
| POST | `/api/agent/messages` | Send a message to the assistant: Multipart form: ``content`` (text), optional ``screen`` (what the owner is looking at), optional ``conversation_id``, and up to 4 ``images`` (JPEG, PNG, or WebP, 5 MB each). Images are re-encoded in memory for this turn and never stored. |
| POST | `/api/agent/transcribe` | Turn a voice memo into text: Multipart field ``audio`` (webm, ogg, mp4, or wav). The audio is sent to the speech-to-text model on your own AI key and never stored. |

## Audit log

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/audit` | List Entries: Who changed what, newest first. Every write is here, with sign-ins and key creation; reads are not. Nothing in it is ever edited or deleted. |
| GET | `/api/audit/verify` | Verify: Recompute every hash from the first entry. An edited, deleted, inserted, or reordered entry breaks the chain at that entry. |
| POST | `/api/audit/undo` | Undo: Undo entries from their before values, newest first, all or nothing. Each undo is a new entry pointing at the one it reverses. A field changed since is never overwritten: the undo is refused with what it holds now. |

## Auth

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/auth/signin` | Signin |
| GET | `/auth/callback` | Callback |
| POST | `/auth/signout` | Signout: End Slate's session and the provider's, so the next sign-in can pick an account. |

## Background agents

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/agents` | Background agents and their modes |
| PATCH | `/api/agents/{key}` | Turn a background agent on or off, or change its mode, when it runs, or its instructions |
| POST | `/api/agents/{key}/run` | Run a background agent now |

## Calendar

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/calendar/accounts` | Connected calendars |
| POST | `/api/calendar/accounts` | Connect a CalDAV calendar such as Fastmail, with an app password |
| PATCH | `/api/calendar/accounts/{account_id}` | Patch Account |
| DELETE | `/api/calendar/accounts/{account_id}` | Remove Account |
| POST | `/api/calendar/accounts/{account_id}/refresh` | Find the account's calendars again |
| POST | `/api/calendar/check` | Sync the Slate calendar if it changed: Asks the calendar server for the Slate calendar's change tag and syncs only when it moved, so a quiet calendar reads no database. The calendar view calls this every minute while it is open and visible. |
| POST | `/api/calendar/sync` | Sync the Slate calendar now |
| GET | `/api/calendar/events` | Events of shown calendars |
| POST | `/api/calendar/events` | Create an event, or change one (with href) |
| POST | `/api/calendar/events/delete` | Delete an event |

## Comments

| Method | Path | Summary |
| --- | --- | --- |
| PATCH | `/api/comments/{comment_id}` | Patch Comment |
| DELETE | `/api/comments/{comment_id}` | Delete Comment |

## Health

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/healthz` | Healthz: Liveness probe. |
| GET | `/readyz` | Readyz: Readiness probe: the storage answers a query. |

## Labels

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/labels` | List Labels |
| POST | `/api/labels` | Create Label |
| PATCH | `/api/labels/{label_id}` | Patch Label |
| DELETE | `/api/labels/{label_id}` | Delete Label |

## Mcp agents

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/mcp-agents` | List Mcp Agents: Named agents MCP connections act as, with their connections and open assigned items. |
| PATCH | `/api/mcp-agents/{agent_id}` | Change Mcp Agent: Rename an agent or set its mode. Browser only: an MCP client cannot change its own. |

## Mcp oauth

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/oauth/consent` | Get Consent: The pending connection request this browser started, for the /connect page, with the agents it could act as and the one it joins by default. |
| POST | `/api/oauth/consent` | Answer Consent: Approve (a one-time code) or deny; the browser then goes back to the client. |

## Notifications

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/push/config` | Push settings: the key browsers subscribe with; 404 when notifications are off |
| PUT | `/api/push/devices` | Save this browser's push subscription, where reminders go |
| POST | `/api/push/devices/remove` | Stop sending reminders to this browser |
| POST | `/api/push/test` | Send a test notification to each of your devices |

## Pending changes

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/pending-changes` | List Pending changes: Changes agents drafted, and those they applied without asking. Newest last: the latest 200, and before them everything still pending. |
| POST | `/api/pending-changes/{pending_id}/apply` | Apply a Pending change: Runs the drafted write once. Applying again returns the same result. |
| POST | `/api/pending-changes/{pending_id}/dismiss` | Dismiss a Pending change |
| POST | `/api/pending-changes/{pending_id}/undo` | Undo an applied change |

## Projects

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/projects` | List Projects |
| POST | `/api/projects` | Create Project |
| GET | `/api/projects/{project_id}` | Get Project |
| PATCH | `/api/projects/{project_id}` | Patch Project |
| DELETE | `/api/projects/{project_id}` | Delete Project |
| POST | `/api/projects/{project_id}/rank` | Rank Project: Move a project in the owner's order, and optionally change its status. |
| POST | `/api/projects/{project_id}/archive` | Archive Project: Archive a project: it leaves the sidebar and pickers, and its items leave every list but the project's page. Its items keep their status and history. |
| POST | `/api/projects/{project_id}/unarchive` | Unarchive Project: Bring an archived project back, with its items as they were. |

## Tasks

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/tasks` | List Tasks |
| POST | `/api/tasks` | Create Task |
| POST | `/api/tasks/quick-add` | Quick Add |
| GET | `/api/tasks/{ref}` | Get Task |
| PATCH | `/api/tasks/{ref}` | Patch Task |
| DELETE | `/api/tasks/{ref}` | Delete Task: Moves the task and its subtasks to the Trash, where they stay for 30 days. |
| POST | `/api/tasks/{ref}/complete` | Complete Task |
| POST | `/api/tasks/{ref}/rank` | Rank Task: Move an item in the owner's order (across every item, or within its project), and optionally change its status: one call for a drop on a board column. |
| POST | `/api/tasks/{ref}/reopen` | Reopen Task |
| GET | `/api/tasks/{ref}/comments` | List Comments |
| POST | `/api/tasks/{ref}/comments` | Add Comment |
| GET | `/api/tasks/{ref}/activity` | List Activity |
| POST | `/api/parse` | Parse |

## Trash

| Method | Path | Summary |
| --- | --- | --- |
| GET | `/api/trash` | List Trash: Deleted tasks, newest first. Each is deleted for good 30 days after ``deleted_at``. Subtasks deleted with their parent are restored with it and not listed. |
| POST | `/api/trash/{ref}/restore` | Restore Task: Puts a task back where it was, with the subtasks deleted along with it. |
| DELETE | `/api/trash/{ref}` | Delete Forever: Deletes a task in the Trash for good, with its subtasks, comments, and history. |
