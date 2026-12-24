/** "Create the card" on a step HQ left without one (#2475): what the page knows of ITS request.
 *
 *  The server is the authority: a running turn with this step's sid is "HQ is writing the card",
 *  and `no_card` is "No card". The one thing only this page can know is that a request went out
 *  and no answer came back. That is never called a refusal: the turn may be the server's. The SAME
 *  turn id is kept, so trying again cannot ask twice. */
import { ApiError } from "../../lib/api";
import type { Said } from "../../lib/i18n/said";
import type { AskCreateCard, AskStep, AskStepList } from "../../types/api";

export interface CreateAttempt extends AskCreateCard {
  turnId: string;
  state: "sending" | "refused" | "uncertain";
  /** The server's reason, for a refusal (or this page's own words, kept). */
  detail: Said;
}

/** What the current step's empty slot shows, or null for none (it has a card, or HQ has not
 *  answered yet). */
export type EmptySlot = "empty" | "refused" | "writing" | "uncertain" | null;

/** Whether a failed request PROVES that HQ was not asked: the server read its own records after
 *  refusing and says so. Nothing else does: a lost answer, a gateway's error page and an expired
 *  login all leave it open. */
export function provenUnasked(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    (err.record as { asked?: unknown } | null | undefined)?.asked === false
  );
}

/** The state after a request failed. A retry's refusal proves nothing about the request before it,
 *  which may still be on its way: it stays uncertain until the server settles it. */
export function afterFailure(
  a: CreateAttempt,
  f: { proven: boolean; retry: boolean; detail: Said },
): CreateAttempt {
  const refused = f.proven && !f.retry;
  return { ...a, state: refused ? "refused" : "uncertain", detail: refused ? f.detail : "" };
}

/** The turn id a press uses: the uncertain attempt's own for the very same step, else a new one.
 *  An attempt whose turn the server has shown (`turnIds`) is settled: its id would only replay the
 *  old answer, and HQ would not be asked. */
export function turnIdFor(
  a: CreateAttempt | null,
  want: AskCreateCard,
  turnIds: ReadonlySet<string>,
  fresh: () => string,
) {
  const again =
    a !== null &&
    a.state === "uncertain" &&
    !turnIds.has(a.turnId) &&
    a.list_id === want.list_id &&
    a.revision === want.revision &&
    a.sid === want.sid;
  return again ? { turnId: a.turnId, retry: true } : { turnId: fresh(), retry: false };
}

/** The uncertain request is settled: the server has its turn, or its step moved on (the request
 *  names that step at that revision, so it could only be refused now). */
export function stillUncertain(
  a: CreateAttempt | null,
  turnIds: ReadonlySet<string>,
  lists: readonly AskStepList[],
): boolean {
  if (a === null || a.state !== "uncertain" || turnIds.has(a.turnId)) return false;
  const list = lists.find((l) => l.id === a.list_id);
  if (!list || list.revision !== a.revision || list.current !== a.sid) return false;
  const step = list.steps.find((s) => s.sid === a.sid);
  return step !== undefined && step.state === "now" && step.cards.length === 0;
}

/** `writing`: a turn asked for this very step's card and still runs. */
export function emptySlot(
  list: AskStepList,
  step: AskStep,
  o: { writing: boolean; attempt: CreateAttempt | null; uncertain: boolean },
): EmptySlot {
  if (list.status !== "active" || step.sid !== list.current) return null;
  if (step.state !== "now" || step.cards.length > 0) return null;
  if (o.writing) return "writing";
  const mine = o.attempt !== null && o.attempt.list_id === list.id && o.attempt.sid === step.sid;
  if (mine && o.uncertain) return "uncertain";
  if (!step.no_card) return null;
  return mine && o.attempt?.state === "refused" ? "refused" : "empty";
}
