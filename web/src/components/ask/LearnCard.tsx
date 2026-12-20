/** What HQ kept of the Commander's words (#2729): one line in the conversation, never a card to
 *  confirm (N1–N7 on #2494). It says what was kept, quotes the words, links to the note in
 *  Library → Memory, and offers Undo, which forgets the note this line saved and nothing else.
 *
 *  Undo acts at once, with no confirm, and reads the note first: only a note of the same notebook
 *  and name that still carries THIS entry's turn as its learned source is forgotten, at the
 *  revision just read. A note that is gone, or that took the name later, reads "Already gone" and
 *  nothing changes. The entry itself stays what the server settled; Undo is the operator's own
 *  delete through the Memory routes. A learn entry still waiting (pending) is drawn as a card. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { api, ApiError } from "../../lib/api";
import { MEMORY_PATH } from "../../lib/routes";
import type { AskOperationCard } from "../../types/api";
import { Led, type LedTone } from "../hud/Meters";
import c from "./AskCards.module.css";

type Saved = NonNullable<AskOperationCard["memory"]>;

function memoryHref(saved: Pick<Saved, "scope" | "slug">, withNote = true): string {
  const q = new URLSearchParams({ project: saved.scope });
  if (withNote && saved.slug) q.set("note", saved.slug);
  return `${MEMORY_PATH}?${q.toString()}`;
}

/** The words the card keeps, verbatim, as a quotation. */
export function LearnQuote({ quote }: { quote?: string }) {
  if (!quote) return null;
  return (
    <blockquote className={c.learnQuote} data-testid="ask-learn-quote">
      “{quote}”
    </blockquote>
  );
}

export function OpenInMemory({ saved, note = true }: { saved: Saved; note?: boolean }) {
  return (
    <Link className={c.libraryLink} to={memoryHref(saved, note)} data-testid="ask-learn-open">
      Open in Memory
    </Link>
  );
}

type UndoState =
  | { k: "idle" }
  | { k: "working" }
  | { k: "undone" }
  | { k: "gone" }
  | { k: "error"; why: string };

/** Is this the note the entry saved: learned, from this entry's turn? */
function savedByThisCard(note: { source?: { kind: string; source: string } | null }, turn: string) {
  const src = note.source;
  return !!turn && !!src && src.kind === "learned" && src.source.endsWith(`/${turn}`);
}

/** Undo, inline: one tap forgets the note (no confirm), then says what it did in words. */
export function LearnUndo({ saved }: { saved: Saved }) {
  const [st, setSt] = useState<UndoState>({ k: "idle" });
  const what = saved.rule ? "rule" : "note";
  const undo = async () => {
    setSt({ k: "working" });
    try {
      const note = await api.memoryNote(saved.scope, saved.slug);
      if (!savedByThisCard(note, saved.turn)) {
        setSt({ k: "gone" });
        return;
      }
      await api.deleteMemoryNote(saved.scope, saved.slug, note.revision);
      setSt({ k: "undone" });
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setSt({ k: "gone" });
      else if (e instanceof ApiError && e.status === 409)
        setSt({ k: "error", why: `The ${what} changed just now. Nothing was forgotten; try again.` });
      else setSt({ k: "error", why: e instanceof Error ? e.message : "The request failed. Try again." });
    }
  };
  if (st.k === "undone" || st.k === "gone") {
    return (
      <span className={c.learnDone} role="status" data-testid="ask-learn-undone" data-result={st.k}>
        <b>{st.k === "undone" ? "Undone" : "Already gone"}</b>{" "}
        {st.k === "undone"
          ? saved.rule
            ? "Forgotten. HQ no longer follows it or sends it to sessions."
            : "Forgotten. It is no longer in memory."
          : `This ${what} was already forgotten or renamed elsewhere. Nothing changed.`}
      </span>
    );
  }
  return (
    <>
      {st.k === "error" ? (
        <span className={c.learnWhy} role="alert" data-testid="ask-learn-error">
          {st.why}
        </span>
      ) : null}
      <button
        type="button"
        className={c.ghost}
        disabled={st.k === "working"}
        onClick={() => void undo()}
        data-testid="ask-learn-undo"
      >
        {st.k === "working" ? "Undoing…" : "Undo"}
      </button>
    </>
  );
}

/** A learn entry once HQ ran it: one line. ``word``/``detail``/``led`` are the entry's settled
 *  outcome, as the card table says it (`OPERATION_OUTCOMES`). */
export function LearnLine({
  p,
  word,
  detail,
  led,
}: {
  p: AskOperationCard;
  word: string;
  detail: string;
  led: LedTone;
}) {
  const kept = p.state === "done" && p.memory;
  const head =
    p.state === "deciding"
      ? "Keeping your words"
      : kept
        ? p.memory?.rule
          ? "Kept as a standing rule"
          : "Kept as a note"
        : word;
  return (
    <div className={c.learnLine} data-testid="ask-learn-line" data-state={p.state}>
      <Led tone={led} />
      <span className={c.learnHead}>{head}</span>
      {p.quote ? (
        <q className={c.learnSaid} data-testid="ask-learn-quote">
          {p.quote}
        </q>
      ) : null}
      {!kept && p.state !== "deciding" && detail ? (
        <span className={c.learnWhy} data-testid="ask-learn-detail">
          {detail}
        </span>
      ) : null}
      <span className={c.learnActs}>
        {p.memory ? <OpenInMemory saved={p.memory} note={p.state !== "failed"} /> : null}
        {kept && p.memory ? <LearnUndo saved={p.memory} /> : null}
      </span>
    </div>
  );
}
