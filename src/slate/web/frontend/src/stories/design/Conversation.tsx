import { useEffect, useRef } from "react";
import ReactMarkdown from "react-markdown";
import { TypeGlyph } from "../../components/ItemType";
import { TaskRow } from "../../components/TaskRow";
import { IconCheck, IconMic } from "../../components/icons";
import { useLookups, useToday } from "../../lib/queries";
import { typeOfTask } from "../mockApi";
import { ProposalCard, useProposalActions, useTasksById } from "./Proposals";
import { useDesk } from "./desk";
import type { Exchange, Note, ReplyCard } from "./model";
import { useGo } from "./nav";

/** A note in a list: no status circle and no date, just what it says. */
export function NoteRow({ note, compact }: { note: Note; compact?: boolean }) {
  const go = useGo();
  return (
    <button
      type="button"
      onClick={() => go(`/notes/${note.id}`)}
      className="flex min-h-[44px] w-full items-center gap-2 border-b border-line/70 bg-panel px-4 text-left hover:bg-hover desk:min-h-[36px] desk:px-5"
    >
      {!compact && (
        <span className="hidden w-[52px] shrink-0 text-meta tabular-nums text-ink3 desk:block">
          {note.key}
        </span>
      )}
      <TypeGlyph icon="note" className="text-blue" />
      <span className="shrink-0 truncate text-body text-ink desk:text-ui">{note.title}</span>
      <span className="min-w-0 flex-1 truncate text-ui text-ink3">
        {note.body
          .replace(/[*`#]/g, "")
          .replace(/\s*\n[-\s]*/g, " ")
          .trim()}
      </span>
      {note.source === "voice" && <IconMic size={12} className="text-ink3" />}
    </button>
  );
}

/** Items the agent made or found, as live rows: complete, edit, or open them right here. */
function ItemsCard({ card }: { card: Extract<ReplyCard, { kind: "items" }> }) {
  const tasks = useTasksById();
  const notes = useDesk((s) => s.notes);
  const lookups = useLookups();
  const today = useToday();
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-panel">
      <h3 className="flex h-8 items-center border-b border-line px-4 text-meta font-medium text-ink3 desk:px-5">
        {card.title}
      </h3>
      <div className="[&>*:last-child>div]:border-b-0 [&>button:last-child]:border-b-0">
        {card.task_ids.map((id) => {
          const task = tasks.get(id);
          return task ? (
            <TaskRow
              key={id}
              task={task}
              today={today}
              lookups={lookups}
              type={typeOfTask(task)}
              hideWhere
              compact
            />
          ) : (
            <div key={id} className="flex h-row items-center gap-2 border-b border-line/70 px-5">
              <span className="skel h-3.5 w-3.5 rounded-full" />
              <span className="skel h-3 w-44" />
            </div>
          );
        })}
        {card.note_ids.map((id) => {
          const note = notes.find((n) => n.id === id);
          return note ? <NoteRow key={id} note={note} compact /> : null;
        })}
      </div>
    </section>
  );
}

function ProposalsCard({ ids }: { ids: string[] }) {
  const all = useDesk((s) => s.proposals);
  const state = useDesk((s) => s.proposalState);
  const { apply } = useProposalActions();
  const list = all.filter((p) => ids.includes(p.id));
  const open = list.filter((p) => (state[p.id] ?? "pending") === "pending");
  return (
    <div className="flex flex-col gap-2">
      {list.map((p) => (
        <ProposalCard key={p.id} proposal={p} />
      ))}
      {/* Always present, so answering the last card does not pull the page up. */}
      <div className="flex h-7 items-center justify-end">
        {open.length > 1 && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => {
              for (const p of open) apply(p);
            }}
          >
            Apply all {open.length}
          </button>
        )}
      </div>
    </div>
  );
}

function ExchangeView({ x }: { x: Exchange }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="max-w-[86%] self-end rounded-xl rounded-br bg-hover px-3.5 py-2.5 text-body text-ink">
        {x.owner.voice_seconds !== undefined && (
          <div className="mb-1 flex items-center gap-1.5 text-meta text-ink3">
            <IconMic size={12} />
            Voice memo, {x.owner.voice_seconds} seconds. Audio not kept.
          </div>
        )}
        {x.owner.images && (
          <div className="mb-1.5 flex gap-1.5">
            {x.owner.images.map((im) => (
              <span
                key={im.name}
                className="chip bg-panel"
                title="Images are read once and not kept"
              >
                {im.name}
              </span>
            ))}
          </div>
        )}
        {x.owner.text && <div className="whitespace-pre-wrap break-words">{x.owner.text}</div>}
      </div>

      <div className="flex gap-3">
        {/* The agent's mark. It blinks only while the agent is working. */}
        <span
          className={`caret mt-[5px] text-prose ${x.streaming ? "caret-live" : ""}`}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {x.steps.length > 0 && (
            <ul className="flex flex-wrap gap-x-4 gap-y-0.5 text-meta leading-[26px] text-ink3">
              {x.steps.map((s) => (
                <li key={s} className="flex items-center gap-1">
                  <IconCheck size={12} />
                  {s}
                </li>
              ))}
            </ul>
          )}
          {x.reply ? (
            <div className="md">
              <ReactMarkdown skipHtml disallowedElements={["img", "a"]} unwrapDisallowed>
                {x.reply}
              </ReactMarkdown>
            </div>
          ) : (
            x.steps.length === 0 && <div className="h-[26px] text-meta leading-[26px] text-ink3" />
          )}
          {x.cards.map((card) =>
            card.kind === "items" ? (
              <ItemsCard key={card.title} card={card} />
            ) : (
              <ProposalsCard key={card.proposal_ids.join()} ids={card.proposal_ids} />
            ),
          )}
        </div>
      </div>
    </div>
  );
}

export function Conversation() {
  const exchanges = useDesk((s) => s.exchanges);
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the reply as it streams
  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [exchanges]);
  return (
    <div ref={ref} className="scroll-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[680px] flex-col gap-9 px-6 pb-8 pt-8">
        {exchanges.map((x) => (
          <ExchangeView key={x.id} x={x} />
        ))}
      </div>
    </div>
  );
}
