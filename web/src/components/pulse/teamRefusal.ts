/** A team refusal as the plan view's team card shows it (#1950, #2940). */
import { ApiError } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";

type Translate = (id: string, values?: Record<string, unknown>) => string;

export type Refusal = {
  step: string | null;
  text: Said;
  code: string;
  /** The server says the sentence itself says nothing was written (#2940). */
  saysNothingWritten?: boolean;
};

export function refusalOf(e: unknown, step: string | null): Refusal {
  if (e instanceof ApiError) {
    const body = (e.record ?? {}) as { code?: string; detail?: string; says_nothing_written?: unknown };
    return {
      step,
      text: body.detail || e.message,
      code: body.code ?? "",
      ...(body.says_nothing_written === true ? { saysNothingWritten: true } : {}),
    };
  }
  return { step, text: keep("missionPlan.team.failed"), code: "" };
}

/** The server's refusal, ending in "Nothing was written." once: some refusals already say it, and
 *  the server says which (`says_nothing_written`), in whatever language the sentence reads. A
 *  server older than this page does not: then its English words are matched, for one release. The
 *  app's own refusal (a kept message) says it already. */
export function refusalText(t: Translate, refusal: Pick<Refusal, "text" | "saysNothingWritten">): string {
  const { text } = refusal;
  if (typeof text !== "string") return said(t, text);
  const s = text.trim().replace(/\.$/, "");
  const saysIt = refusal.saysNothingWritten ?? /nothing was written/i.test(s);
  return saysIt ? `${s}.` : t("missionPlan.team.nothingWritten", { text: s });
}
