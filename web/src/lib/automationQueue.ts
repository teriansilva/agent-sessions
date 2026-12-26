/** The automation queue's words (#2422): a step that launches a session waits for a free slot
 *  instead of failing, and capacity is kept for automations. Pure, so every surface (the
 *  Specialists pool line, Settings → Session limit, the Automations list and a run's detail)
 *  says the same thing. Queued is the idle grey (docs/design.md §7): waiting, never a failure. */
import type { RunQueue } from "../types/automations";
import { formatTime, siteLocale } from "./i18n/format";
import { t } from "./i18n/runtime";

/** 1st, 2nd, 3rd, 4th … 11th, 12th, 13th … 21st. */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** `21:14`, local time. */
export function hhmm(ts: number): string {
  return formatTime(ts * 1000, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB"));
}

/** A queued run's words; "Waiting to try again" when no limit is full: something its start must
 *  read could not answer, and it is asked again (#2479). */
const queueWords = (q: RunQueue): string =>
  q.capacity === "store" ? t("automationQueue.tryAgain") : t("automationQueue.queued");

/** What a run waits for when it is not a slot (#2481): its automation to run again, or the delay
 *  before it is tried again. Null for an ordinary place in line. */
export function waitWords(q: RunQueue): string | null {
  if (q.capacity === "paused") return t("automationQueue.kept");
  if (q.capacity === "retry") return t("automationQueue.tryAgain");
  return null;
}

/** A queued run's row sub-line: `Queued for a free slot · since 21:14 · 2nd in line`. */
export function queueLine(q: RunQueue, clock: (ts: number) => string = hhmm): string {
  const wait = waitWords(q);
  if (wait) return t("automationQueue.waitSince", { wait, time: clock(q.since) });
  return t("automationQueue.line", {
    wait: queueWords(q),
    time: clock(q.since),
    place: ordinal(q.position),
  });
}

/** The detail panel's Outcome: `Queued for a free slot · 2nd in line`. */
export function queueOutcome(q: RunQueue): string {
  const wait = waitWords(q);
  if (wait) return wait;
  return t("automationQueue.outcome", { wait: queueWords(q), place: ordinal(q.position) });
}

/** The notice body: what is full, in the server's words, and that nothing has failed. */
export function queueNoticeBody(q: RunQueue): string {
  if (q.capacity === "paused") return t("automationQueue.notice.paused");
  if (q.capacity === "retry") {
    return q.detail
      ? t("automationQueue.notice.retryWhy", { detail: q.detail.replace(/[.\s]+$/, "") })
      : t("automationQueue.notice.retry");
  }
  const fallback =
    q.capacity === "concurrency"
      ? t("automationQueue.notice.concurrency")
      : q.capacity === "store"
        ? t("automationQueue.notice.storeUnread")
        : t("automationQueue.notice.full");
  const what = (q.detail || fallback).replace(/[.\s]+$/, "");
  const capital = `${what.charAt(0).toUpperCase()}${what.slice(1)}`;
  return q.capacity === "store"
    ? t("automationQueue.notice.store", { what: capital })
    : t("automationQueue.notice.slot", { what: capital });
}

/** The Automations list header: `3 queued · waiting for a free slot`, or "" for an empty queue
 *  (nothing is shown then). */
export function queueHeader(length: number | undefined): string {
  return length && length > 0 ? t("automationQueue.header", { n: String(length) }) : "";
}

/** The slots a reservation keeps: never more than the limit itself (`min(reserved, max)`). */
export function effectiveReserve(reserved: number, max: number): number {
  return Math.max(0, Math.min(reserved, max));
}

/** The reservation's one-line consequence. `where` is the surface: the specialist pool or the
 *  session limit. When the whole limit is reserved it says plainly that only automations start. */
export function reserveHelp(max: number, reserved: number, where: "pool" | "sessions"): string {
  const eff = effectiveReserve(reserved, max);
  if (eff >= max)
    return where === "pool"
      ? t("automationQueue.reserve.poolAll", { max: String(max) })
      : t("automationQueue.reserve.sessionsAll", { max: String(max) });
  return t("automationQueue.reserve.help", { free: String(max - eff), max: String(max) });
}

/** Why a reserve can't be saved against this limit, or "" when it can. The server stays the
 *  authority (it answers 422); this only keeps an obviously refused save from being sent.
 *  `limitWord` names the limit the sentence is about (each has its own message). */
export function reserveProblem(
  max: number,
  reserved: number,
  limitWord: "pool limit" | "session limit",
): string {
  if (Number.isInteger(max) && Number.isInteger(reserved) && reserved > max)
    return limitWord === "pool limit"
      ? t("automationQueue.reserve.overPool", { max: String(max) })
      : t("automationQueue.reserve.overSessions", { max: String(max) });
  return "";
}
