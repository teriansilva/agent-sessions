/** HQ's batch reports (#2727, epic #2494 P3): where each report message sits in the thread and
 *  what its lead note says. Pure, and in its own module so `BatchReport.tsx` exports components only. */
import { formatList } from "../../lib/i18n/format";
import type { AskBatchMember, AskBatchReport, AskBatchState } from "../../types/api";

/** A member's state in HQ's own fixed words: the verb phrase for the lead note and its line
 *  (`[one, many]`) and what the line adds when the session left no words. Never model or agent
 *  text. */
export const BATCH_WORDS: Record<AskBatchState, { count: [string, string]; detail: string }> = {
  done: { count: ["is done", "are done"], detail: "It finished what it was given." },
  finished: { count: ["finished its turn", "finished their turns"], detail: "It did not report." },
  asks: { count: ["has a question for you", "have questions for you"], detail: "" },
  blocked: {
    count: ["is stuck without you", "are stuck without you"],
    detail: "It cannot go on without you. Open the session.",
  },
  needs_you: {
    count: ["waits for your decision", "wait for your decision"],
    detail: "Its decision is waiting in the session.",
  },
  failed: { count: ["failed", "failed"], detail: "Its turn ended with an error." },
  stopped: { count: ["was stopped", "were stopped"], detail: "Its turn was stopped." },
  unconfirmed: {
    count: ["could not be confirmed", "could not be confirmed"],
    detail: "Open the session to check whether its turn finished.",
  },
  ended: { count: ["is gone", "are gone"], detail: "Archived or gone." },
  working: { count: ["is still working", "are still working"], detail: "I’ll report it when it is done." },
};

const ASKED: [string, string] = ["had a question for you", "had questions for you"];

/** `n` and its noun, `one` or `many` by the count. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The card's lead: a short note in HQ's own fixed words, from the members' states only, in the
 *  card's order of first mention ("Of the 3 sessions I handed work to, 2 are done and 1 has a
 *  question for you."). Never a session's words, which stay on their rows. */
export function leadLine(members: AskBatchMember[], more = 0): string {
  // A question no longer waiting (answered, or its session moved on) is told in the past tense.
  const phrase = (m: AskBatchMember) => (m.state === "asks" && !openQuestion(m) ? ASKED : BATCH_WORDS[m.state].count);
  const counts = new Map<[string, string], number>();
  for (const m of members) counts.set(phrase(m), (counts.get(phrase(m)) ?? 0) + 1);
  const total = members.length + more;
  if (total === 1 && members.length === 1) return `The session I handed work to ${phrase(members[0])[0]}.`;
  const parts = [...counts].map(([words, n]) => `${n} ${words[n === 1 ? 0 : 1]}`);
  const tail = more > 0 ? ` ${plural(more, "more is", "more are")} not listed here.` : "";
  return `Of the ${total} sessions I handed work to, ${formatList(parts)}.${tail}`;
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
    for (const t of turns) {
      if (t.at !== null && t.at <= r.ts) place = t.id;
    }
    if (!place && turns.some((t) => t.id === r.for_turn)) place = r.for_turn;
    out.set(place, [...(out.get(place) ?? []), r]);
  }
  return out;
}
