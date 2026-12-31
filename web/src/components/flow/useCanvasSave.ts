/** One Save of the canvas (#3033): the review, the operator's answers, and the save itself. The
 *  server decides everything it shows. A save that got no answer is finished by sending the very
 *  same request again, so a second try never does something else than what was reviewed. That
 *  request outlives the dialog: a new automation's id comes from its operation, so the same draft
 *  under another one would create it twice. */
import { useCallback, useState } from "react";

import { ApiError, api } from "../../lib/api";
import { keep, type Said } from "../../lib/i18n/said";
import type {
  CanvasDraft,
  ChangesResult,
  ChangesReview,
  ConsentAnswer,
  SaveRequest,
} from "../../types/flowChanges";
import { errorSaid } from "../automations/errorSaid";
import type { Unfinished } from "./startEdits";

export type SavePhase =
  | {
      at: "review";
      draft: CanvasDraft;
      review: ChangesReview;
      unfinished: Unfinished[];
      /** Not what was shown before: something changed in between. */
      moved: boolean;
    }
  | { at: "unanswered" }
  | { at: "result"; result: ChangesResult; unfinished: Unfinished[] };

/** A save whose outcome is not taken over yet. */
export interface PendingSave {
  request: SaveRequest;
  unfinished: Unfinished[];
  /** It was answered, and only this page could not follow. */
  answer?: ChangesResult;
}

/** The server turned the request down before it wrote anything. A 5xx never proves that: it may come
 *  from something in between, after the server began. */
const refused = (e: unknown) => e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408;

function newReview(e: unknown): ChangesReview | null {
  const body = e instanceof ApiError ? (e.record as { code?: string; review?: ChangesReview }) : null;
  return body?.code === "review_again" && body.review ? body.review : null;
}

export function useCanvasSave(
  /** Takes over what was saved. True: nothing is left to tell, so no dialog says it. */
  onAnswer: (result: ChangesResult, request: SaveRequest) => Promise<boolean>,
  /** One that was kept with the draft. */
  kept: PendingSave | null = null,
) {
  const [pending, setPending] = useState(kept);
  const [phase, setPhase] = useState<SavePhase | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");

  /** Shows the review. False when there is nothing to decide or to know: only steps change, and no
   *  start waits for them. */
  const open = useCallback(async (draft: CanvasDraft, unfinished: Unfinished[]) => {
    const review = await api.reviewChanges(draft);
    if (!draft.automations.length && !review.held.length && review.items.every((i) => i.state === "open"))
      return false;
    setError("");
    setPhase({ at: "review", draft, review, unfinished, moved: false });
    return true;
  }, []);

  async function send(save: PendingSave, again: boolean) {
    const { request, unfinished } = save;
    setBusy(true);
    setError("");
    setPending(save);
    /** Unknown until the same request is answered, and it says why where there is a why. */
    const wait = (e: unknown) => {
      setPhase({ at: "unanswered" });
      if (e instanceof ApiError) setError(errorSaid(e, keep("canvas.save.failed")));
    };
    try {
      let result = save.answer;
      if (!result)
        try {
          result = await api.saveChanges(request);
        } catch (e) {
          const review = newReview(e);
          const wrote = again && !!review?.items.some((i) => i.state === "saved");
          if (review && !wrote) {
            const draft = { playbook: request.playbook, automations: request.automations };
            setPending(null);
            setPhase({ at: "review", draft, review, unfinished, moved: true });
            return;
          }
          if (!review) {
            // Of a repeat it says nothing about the first try.
            if (again || !refused(e)) return wait(e);
            setPending(null);
            setError(errorSaid(e, keep("canvas.save.failed")));
            return;
          }
          // The first try wrote a part. The page takes that over; the rest is reviewed anew.
          const items = review.items.map((i) => (i.state === "open" ? { ...i, state: "not_tried" as const } : i));
          result = { saved: false, items, held: review.held, projects: review.projects };
        }
      setPending({ ...save, answer: result });
      try {
        const told = await onAnswer(result, request);
        setPending(null);
        setPhase(told && !unfinished.length ? null : { at: "result", result, unfinished });
      } catch (e) {
        wait(e);
      }
    } finally {
      setBusy(false);
    }
  }
  const confirm = (answers: Record<string, ConsentAnswer>) => {
    if (phase?.at !== "review") return;
    const { draft, review, unfinished } = phase;
    const request = { ...draft, digest: review.digest, operation_id: crypto.randomUUID(), answers };
    void send({ request, unfinished }, false);
  };
  const finish = () => {
    if (pending) void send(pending, true);
  };
  /** Back to the save that is not settled. Nothing else is saved before it. */
  const resume = () => {
    setError("");
    setPhase({ at: "unanswered" });
  };
  const close = useCallback(() => {
    setPhase(null);
    setError("");
  }, []);
  return { phase, pending, busy, error, open, confirm, finish, resume, close };
}
