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
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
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
  const t = useT();
  if (!quote) return null;
  return (
    <blockquote className={c.learnQuote} data-testid="ask-learn-quote">
      {t("hqSteps.learn.quote", { quote })}
    </blockquote>
  );
}

export function OpenInMemory({ saved, note = true }: { saved: Saved; note?: boolean }) {
  const t = useT();
  return (
    <Link className={c.libraryLink} to={memoryHref(saved, note)} data-testid="ask-learn-open">
      {t("hqSteps.learn.openInMemory")}
    </Link>
  );
}

type UndoState =
  | { k: "idle" }
  | { k: "working" }
  | { k: "undone" }
  | { k: "gone" }
  | { k: "error"; why: Said };

/** Is this the note the entry saved: learned, from this entry's turn? */
function savedByThisCard(note: { source?: { kind: string; source: string } | null }, turn: string) {
  const src = note.source;
  return !!turn && !!src && src.kind === "learned" && src.source.endsWith(`/${turn}`);
}

/** Undo, inline: one tap forgets the note (no confirm), then says what it did in words. */
export function LearnUndo({ saved }: { saved: Saved }) {
  const t = useT();
  const [st, setSt] = useState<UndoState>({ k: "idle" });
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
        setSt({
          k: "error",
          why: keep(saved.rule ? "hqSteps.learn.ruleChanged" : "hqSteps.learn.noteChanged"),
        });
      else setSt({ k: "error", why: e instanceof Error ? e.message : keep("hqSteps.learn.failed") });
    }
  };
  if (st.k === "undone" || st.k === "gone") {
    return (
      <span className={c.learnDone} role="status" data-testid="ask-learn-undone" data-result={st.k}>
        <b>{st.k === "undone" ? t("hqSteps.learn.undone") : t("hqSteps.learn.alreadyGone")}</b>{" "}
        {st.k === "undone"
          ? saved.rule
            ? t("hqSteps.learn.ruleForgotten")
            : t("hqSteps.learn.noteForgotten")
          : saved.rule
            ? t("hqSteps.learn.ruleGone")
            : t("hqSteps.learn.noteGone")}
      </span>
    );
  }
  return (
    <>
      {st.k === "error" ? (
        <span className={c.learnWhy} role="alert" data-testid="ask-learn-error">
          {said(t, st.why)}
        </span>
      ) : null}
      <button
        type="button"
        className={c.ghost}
        disabled={st.k === "working"}
        onClick={() => void undo()}
        data-testid="ask-learn-undo"
      >
        {st.k === "working" ? t("hqSteps.learn.undoing") : t("hqSteps.learn.undo")}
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
  const t = useT();
  const kept = p.state === "done" && p.memory;
  const head =
    p.state === "deciding"
      ? t("hqSteps.learn.keeping")
      : kept
        ? p.memory?.rule
          ? t("hqSteps.learn.keptRule")
          : t("hqSteps.learn.keptNote")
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
