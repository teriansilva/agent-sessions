import { t } from "../../lib/i18n/runtime";
import type { ImportHeld, ImportOutcome, ImportResult } from "../../types/memory";

/** What each outcome is called, in the order a result reads. A held or refused file is NOT a tray
 *  item: nothing of it is stored, and the fix is made in the agent's own memory (#1471). */
const n_ = (n: number) => ({ count: n, n: String(n) });
const PHRASES: [ImportOutcome, (n: number) => string][] = [
  ["imported", n => t("memory.import.outcome.imported", n_(n))],
  ["updated", n => t("memory.import.outcome.updated", n_(n))],
  ["kept_edits", n => t("memory.import.outcome.keptEdits", n_(n))],
  ["held", n => t("memory.import.outcome.held", n_(n))],
  ["refused", n => t("memory.import.outcome.refused", n_(n))],
  ["left_out", n => t("memory.import.outcome.leftOut", n_(n))],
  ["skipped_deleted", n => t("memory.import.outcome.skippedDeleted", n_(n))],
  ["unchanged", n => t("memory.import.outcome.unchanged", n_(n))],
];

/** The most sources one import takes (the server refuses more). The rest go in a second run. */
export const MAX_SOURCES = 16;

/** "3 notes", "1 place", "2 files" in the active language. */
export const notes = (n: number) => t("memory.import.notes", { count: n, n: String(n) });
export const places = (n: number) => t("memory.import.places", { count: n, n: String(n) });
export const message = (e: unknown) => (e instanceof Error ? e.message : t("memory.requestFailed"));
export const labelsOf = (items: { label: string }[]) =>
  [...new Set(items.map(s => s.label).filter(Boolean))].join(" / ") || t("memory.import.theAgent");

/** How many of the held-back files belong to the sources THIS import read — never another
 *  source's, which the project-wide list also holds (Hermes on #1484). */
export function heldFor(r: ImportResult, held: ImportHeld[]): number {
  const read = new Set(r.sources.filter(s => s.state === "ok").map(s => s.path));
  return held.filter(h => read.has(h.source)).length;
}

/** One sentence for an import's result: every outcome that happened, never "all moved" when some
 *  did not. ``stillHeld`` is how many files of the sources it read are held back or refused NOW
 *  (`heldFor`): a file that stays held is `unchanged` to a repeat import, but it is still not in
 *  shared memory, so the line says so whenever any remain. */
export function resultLine(r: ImportResult, stillHeld = 0): string {
  const read = r.sources.filter(s => s.state === "ok");
  const files = read.reduce((a, s) => a + (s.files ?? 0), 0);
  const parts = PHRASES.filter(([k]) => r.totals[k]).map(([k, say]) => say(r.totals[k]));
  let text = t("memory.import.line", {
    notes: notes(files),
    places: places(read.length),
    parts: parts.join(", ") || t("memory.import.nothing"),
  });
  if (r.unavailable) {
    const why = r.sources.filter(s => s.state !== "ok").map(s => s.reason).filter(Boolean);
    const values = { count: r.unavailable, n: String(r.unavailable), why: why.join("; ") };
    text += " " + (why.length ? t("memory.import.unreadableWhy", values) : t("memory.import.unreadable", values));
  }
  const held = Math.max(stillHeld, r.totals.held + r.totals.refused);
  if (held) {
    text += " " + t("memory.import.heldBack", { count: held, n: String(held), agent: labelsOf(read) });
  }
  return text;
}
