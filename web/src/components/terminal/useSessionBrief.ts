import { useRef, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

/** What a session brief shows that a review writes: the summary, the recap timeline, the
 *  intervention pair and when it was reviewed. */
export type BriefState = {
  summary: string;
  recap: string;
  interventionRequired: boolean;
  interventionReason: string;
  reviewedAt: number | null;
};

export type BriefInput = {
  summary?: string;
  recap?: string;
  interventionRequired?: boolean;
  interventionReason?: string;
  reviewedAt?: number | null;
};

const fromInput = (i: BriefInput): BriefState => ({
  summary: i.summary ?? "",
  recap: i.recap ?? "",
  interventionRequired: !!i.interventionRequired,
  interventionReason: i.interventionReason ?? "",
  reviewedAt: i.reviewedAt ?? null,
});

/** The session brief's state and its "Review now" (#481, #744), shared by the brief modal and
 *  the API pane's Properties → Session tab so the two can never drift apart.
 *
 *  Seeded from the row the surface already holds. Until a local "Review now" produces a result,
 *  incoming props keep reconciling (#867 review round 4: the row may still be loading when the
 *  brief opens). Once it has, THIS surface owns the state — the review is newer than the row the
 *  store holds — until a row arrives reviewed later still. Keyed to `sessionId`: switching
 *  sessions starts over, and a review settles only the request and the session lifetime that
 *  started it (a late answer after A → B, or A → B → A, is dropped and ends no other request's
 *  busy state). Derived-
 *  state reconciliation during render, so there is no extra commit. */
export function useSessionBrief(sessionId: string, input: BriefInput) {
  const tl = useT();
  const incoming = fromInput(input);
  const incomingKey = JSON.stringify(incoming);
  // `life` counts the times this surface was pointed at a session: every switch starts a new one,
  // A → B → A included, so a request started in an earlier life never regains authority just
  // because the same session is shown again (Hermes on #2569).
  const [brief, setBrief] = useState<{
    id: string;
    life: number;
    state: BriefState;
    owned: boolean;
    seen: string;
  }>(() => ({ id: sessionId, life: 0, state: incoming, owned: false, seen: incomingKey }));
  if (brief.id !== sessionId) {
    // Re-pointed at another session: nothing of the previous one's brief carries over.
    setBrief({ id: sessionId, life: brief.life + 1, state: incoming, owned: false, seen: incomingKey });
  } else if (incomingKey !== brief.seen) {
    // A long-lived surface (#2567, the Properties tab) keeps listening after a local review: a row
    // reviewed LATER than the result it holds (a newer review elsewhere) takes over again.
    const newer =
      incoming.reviewedAt !== null &&
      (brief.state.reviewedAt === null || incoming.reviewedAt > brief.state.reviewedAt);
    setBrief({
      ...brief,
      seen: incomingKey,
      state: !brief.owned || newer ? incoming : brief.state,
      owned: brief.owned && !newer,
    });
  }
  const current = brief.id === sessionId;
  const state = current ? brief.state : incoming;
  // The one review this surface shows: its life and its own request number. Only that request
  // settles it, and only while its life is the current one is it shown, so an obsolete request
  // can neither end another request's busy state nor show its error elsewhere.
  const [run, setRun] = useState<{ life: number; req: number; reviewing: boolean; error: Said | null }>({
    life: 0,
    req: 0,
    reviewing: false,
    error: null,
  });
  const requests = useRef(0);
  const shown = current && run.life === brief.life;
  const reviewing = shown && run.reviewing;
  const error = shown ? run.error : null;

  const reviewNow = async () => {
    if (reviewing) return;
    const asked = sessionId;
    const life = brief.life;
    const req = ++requests.current;
    setRun({ life, req, reviewing: true, error: null });
    let error: Said | null = null;
    try {
      const r = await api.reviewNow(asked);
      // Accepted only by the life that asked: a switch away (and back) since drops it.
      setBrief((b) =>
        b.id !== asked || b.life !== life
          ? b
          : {
              ...b,
              owned: true, // this result is newer than any row the surface can hand us
              state: {
                summary: r.ai_summary,
                recap: r.ai_recap,
                interventionRequired: r.intervention_required,
                interventionReason: r.intervention_reason,
                reviewedAt: r.reviewed_at,
              },
            },
      );
    } catch (e) {
      // 409 = unconfigured; 422 = the model found no work to describe yet; anything else = the
      // review failed. In every case the last good result stays.
      const status = e instanceof ApiError ? e.status : 0;
      error =
        status === 409
          ? keep("terminal.brief.unconfigured")
          : status === 422
            ? keep("terminal.brief.nothingYet")
            : keep("terminal.brief.failed");
    }
    // Settled only if it is still the request on record; a newer one owns `run` otherwise.
    setRun((r) => (r.req !== req ? r : { ...r, reviewing: false, error }));
  };

  // The error is kept as its message and worded here, in the language active when it is shown.
  return { state, reviewing, error: error ? said(tl, error) : null, reviewNow };
}

/** The recap is a newline-separated timeline by contract (review.py `_recap_shape_guard`), so
 *  one non-empty line is one step. Blank lines are already dropped server-side; trimming here
 *  keeps a hand-seeded or legacy value rendering the same way. */
export function recapSteps(recap: string): string[] {
  return recap
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}
