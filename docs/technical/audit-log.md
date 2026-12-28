# Audit log

Slate keeps one append-only log of every change: who made it, through which door, and
each changed field's before and after. Settings → Activity shows it, each item links to
its own history, and Undo everywhere (Activity, and Review's "Applied without asking")
reverses log entries.

## Where entries come from

Every unit of work is an `AuditedUnitOfWork` (`repositories/audited.py`). Its
repositories read what was stored, make the write, and buffer one `AuditEvent` with only
the fields that changed. `commit` seals the buffer into the hash chain and inserts it,
then the data commits: the entry and the change are one transaction, so they cannot
disagree, and logging adds no extra database round trip that would wake Neon.

Because capture sits under the services, a new write path is logged without any extra
code. A **new repository** needs a wrapper in `repositories/audited.py` (or a line in
its "Not logged" list saying why not).

Who acted comes from `slate/audit.py`'s `AuditContext`, set by each entry point:

| Entry point | actor | source | group |
| --- | --- | --- | --- |
| Browser request | owner | ui | the request |
| REST key | owner (`meta.via` names the key) | rest | the request |
| MCP tool call | mcp, the connection's named agent | mcp | the tool call |
| Sidebar assistant | assistant, "Slate agent" | agent | one reply |
| Background agent run | background, by name (e.g. the morning plan) | agent | the run |
| Calendar sync, habit roll-forward, seed | system | system | the call |

## What an entry holds

`action` (verb style: `task.updated`, `task.deleted`, `auth.signed_in`), the target's
type, id, and label at the time, `item_id` (the item a comment belongs to), `changes`
as `{field: {before, after}}`, `meta` (what a delete cleared elsewhere), and
`reverses_id` on an undo. A created record lists only its non-default fields; a deleted
one lists what recreating it needs.

Secrets are never written: the AI key, a calendar app password, and API keys appear as
`{field: {changed: true}}`. Bookkeeping no one decides stays out (`last_used_at`, token
refreshes, sync cursors, background agents' run marks, Review's 30-day cleanup). Reads
are not logged.

## The hash chain

Each entry stores `hash = sha256(canonical JSON of the entry, including prev_hash)`,
with `seq` counting from 1 per workspace. `GET /api/audit/verify` recomputes the chain:
an edited entry fails its own hash, a deleted or inserted one leaves a gap or a broken
link. Cutting entries off the end is invisible to the chain alone, so verify reports the
head hash to compare with one noted earlier.

Appends to one workspace's chain take turns. On Postgres the commit takes
`pg_advisory_xact_lock` before reading the tail; on SQLite the writing transaction
already holds the only write lock. `UNIQUE (workspace_id, seq)` is the backstop: a
racing second writer fails rather than forking the chain. Triggers on both backends
refuse `UPDATE` and `DELETE`, so tampering means switching the guard off first.

## Undo

Undo uses an entry's own before values (`services/audit.py`) and writes new entries
pointing at the one it reverses; nothing is edited. An entry is reversed once (checked
under the chain lock, so two racing undos cannot both commit); undoing an undo is a redo.

- **Conflicts:** an update is undone only if every field still holds its `after`. If
  anything changed since, the undo is refused, names each field and what it holds now,
  and changes nothing. Slate never overwrites a later edit.
- **Created:** an item goes to the Trash; anything else is deleted (refused if edited
  since). Undoing a new project, area, or label is the owner's call, since items may
  have been filed under it.
- **Deleted:** comes back with the same id; what the delete cleared (an area's items
  and projects, a label on items) is put back where it is still empty.

Not reversible, and why: deleting an item for good (its comments and history go with
it); sign-ins and workspace creation (events, not changes); secrets (never logged);
API keys and calendar connections (security settings, changed in their own screens);
finishing a run of a repeating item (it counts toward the streak); Review decisions
(undo the change itself); creating a named agent (agents are never deleted).

Review's Undo for agent writes reverses the entries the write made
(`PendingChange.detail.audit_ids`). Calendar events live on the calendar server, not in
the log, so `save_event` keeps its own undo steps, as do Review entries from before the
log.

History before the log (migration 0030) is not copied in; each item's activity feed
still holds it.
