/** HQ's batch reports (#2727, epic #2494 P3): where each report message sits in the thread and
 *  what its lead note says. Pure, and in its own module so `BatchReport.tsx` exports components only. */
import { formatList } from "../../lib/i18n/format";
import { t } from "../../lib/i18n/runtime";
import type { AskBatchMember, AskBatchReport, AskBatchState } from "../../types/api";

/** A member's state in HQ's own fixed words, as catalog ids: `phrase`, the verb phrase for its
 *  line and a lead note about one session ("is done"); `count`, the lead note's part for a
 *  number of sessions (a plural message taking `count` and `n`); and `detail`, what the line adds
 *  when the session left no words ("" for none). Never model or agent text. */
export const BATCH_WORDS: Record<AskBatchState, { phrase: string; count: string; detail: string }> = {
  done: { phrase: "hqSteps.batch.done", count: "hqSteps.batch.doneN", detail: "hqSteps.batch.doneDetail" },
  finished: {
    phrase: "hqSteps.batch.finished",
    count: "hqSteps.batch.finishedN",
    detail: "hqSteps.batch.finishedDetail",
  },
  asks: { phrase: "hqSteps.batch.asks", count: "hqSteps.batch.asksN", detail: "" },
  blocked: {
    phrase: "hqSteps.batch.blocked",
    count: "hqSteps.batch.blockedN",
    detail: "hqSteps.batch.blockedDetail",
  },
  needs_you: {
    phrase: "hqSteps.batch.needsYou",
    count: "hqSteps.batch.needsYouN",
    detail: "hqSteps.batch.needsYouDetail",
  },
  failed: { phrase: "hqSteps.batch.failed", count: "hqSteps.batch.failedN", detail: "hqSteps.batch.failedDetail" },
  stopped: {
    phrase: "hqSteps.batch.stopped",
    count: "hqSteps.batch.stoppedN",
    detail: "hqSteps.batch.stoppedDetail",
  },
  unconfirmed: {
    phrase: "hqSteps.batch.unconfirmed",
    count: "hqSteps.batch.unconfirmedN",
    detail: "hqSteps.batch.unconfirmedDetail",
  },
  ended: { phrase: "hqSteps.batch.ended", count: "hqSteps.batch.endedN", detail: "hqSteps.batch.endedDetail" },
  working: {
    phrase: "hqSteps.batch.working",
    count: "hqSteps.batch.workingN",
    detail: "hqSteps.batch.workingDetail",
  },
};

const ASKED = { phrase: "hqSteps.batch.asked", count: "hqSteps.batch.askedN", detail: "" };

/** `n` and its noun, `one` or `many` by the count. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The card's lead: a short note in HQ's own fixed words, from the members' states only, in the
 *  card's order of first mention ("Of the 3 sessions I handed work to, 2 are done and 1 has a
 *  question for you."). Never a session's words, which stay on their rows. */
export function leadLine(members: AskBatchMember[], more = 0): string {
  // A question no longer waiting (answered, or its session moved on) is told in the past tense.
  const phrase = (m: AskBatchMember) => (m.state === "asks" && !openQuestion(m) ? ASKED : BATCH_WORDS[m.state]);
  const counts = new Map<{ phrase: string; count: string }, number>();
  for (const m of members) counts.set(phrase(m), (counts.get(phrase(m)) ?? 0) + 1);
  const total = members.length + more;
  if (total === 1 && members.length === 1)
    return t("hqSteps.batch.leadOne", { what: t(phrase(members[0]).phrase) });
  const parts = formatList([...counts].map(([words, n]) => t(words.count, { count: n, n: String(n) })));
  return more > 0
    ? t("hqSteps.batch.leadMore", { total: String(total), parts, count: more, n: String(more) })
    : t("hqSteps.batch.lead", { total: String(total), parts });
}

/** A question still waiting on the Commander: its report is the session's current one. */
export const openQuestion = (m: AskBatchMember) => m.state === "asks" && m.answer?.live === true;

/** Where each card goes: after the newest turn asked no later than the card was written, so it
 *  reads in time order between turns; one written before every turn on screen goes after the turn
 *  it reports on, and one with neither goes last (`""`). */
export function reportPlaces(
  turns: { id: string; at: number | null }[],
  reports: AskBatchReport[],
): Map<string, AskBatchReport[]> {
  const out = new Map<string, AskBatchReport[]>();
  for (const r of reports) {
    let place = "";
    for (const turn of turns) {
      if (turn.at !== null && turn.at <= r.ts) place = turn.id;
    }
    if (!place && turns.some((turn) => turn.id === r.for_turn)) place = r.for_turn;
    out.set(place, [...(out.get(place) ?? []), r]);
  }
  return out;
}
