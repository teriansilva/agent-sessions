/** Wording for the live strip (#1064). Pure, so each branch is a table test.
 *
 *  The strip states FACTS the server derived — a status word, seconds since visible output, the
 *  prompt class while waiting, the recap's age. It never guesses at intent: "quiet" is not "done",
 *  and "not observed" is not "quiet" (the server has seen no output, so it cannot say). */
import type { MissionNowSession } from "../../types/api";
import { idPrefix } from "../../app/engineRoster";
import { t } from "../../lib/i18n/runtime";

/** Missions whose sessions can be doing something. Everything else shows no strip. */
export const LIVE_STATES: ReadonlySet<string> = new Set([
  "dispatching",
  "running",
  "review",
]);

/** Poll cadence while the tab is visible. The route is cheap (no model call, no write). */
export const NOW_POLL_MS = 10_000;

export function ago(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const PROMPT_WORD: Record<string, () => string> = {
  choice: () => t("missions.now.prompt.choice"),
  confirm: () => t("missions.now.prompt.confirm"),
  question: () => t("missions.now.prompt.question"),
};

/** An API member's line (#1900). Its status comes from the session's structured state, not from a
 *  screen, so it speaks in turns: a turn in flight, requests waiting, at rest. The age is the
 *  newest turn's. */
function apiPhrase(s: MissionNowSession): string {
  const since = s.seconds_since_output;
  const at = since == null ? null : ago(since);
  switch (s.status) {
    case "producing":
      return at === null ? t("missions.now.api.producing") : t("missions.now.api.producingSince", { ago: at });
    case "at_prompt": {
      const n = s.pending_count ?? 0;
      return at === null
        ? t("missions.now.api.atPrompt", { count: n, n: String(n) })
        : t("missions.now.api.atPromptSince", { count: n, n: String(n), ago: at });
    }
    case "quiet":
      return at === null ? t("missions.now.api.quiet") : t("missions.now.api.quietSince", { ago: at });
    default:
      return at === null ? t("missions.now.api.unobserved") : t("missions.now.api.unobservedSince", { ago: at });
  }
}

/** The session's line: what it is doing, in words. */
export function nowPhrase(s: MissionNowSession): string {
  if (s.api) return apiPhrase(s);
  const since = s.seconds_since_output;
  switch (s.status) {
    case "producing":
      return since == null
        ? t("missions.now.producing")
        : t("missions.now.producingSince", { ago: ago(since) });
    case "at_prompt": {
      const word = PROMPT_WORD[s.prompt_class ?? ""];
      const what = word ? word() : t("missions.now.prompt.other");
      return since == null
        ? t("missions.now.atPrompt", { what })
        : t("missions.now.atPromptSince", { what, ago: ago(since) });
    }
    case "quiet":
      return since == null ? t("missions.now.quiet") : t("missions.now.quietFor", { ago: ago(since) });
    default:
      return t("missions.now.unobserved");
  }
}

/** The recap half of the line, or null when there has been no recap. */
export function recapPhrase(s: MissionNowSession): string | null {
  if (s.recap_age_s == null) return null;
  return s.recap_older_than_output
    ? t("missions.now.recapStale", { ago: ago(s.recap_age_s) })
    : t("missions.now.recap", { ago: ago(s.recap_age_s) });
}

/** `claude:3f2a…` → `claude · 3f2a`. The strip names sessions by engine and a short id. */
export function sessionLabel(key: string): string {
  const [engine, id] = key.includes(":") ? key.split(/:(.*)/s, 2) : ["", key];
  // The engine's native-id prefix (`ses_`, `session_`) comes from its manifest (#853 P4).
  const prefix = engine ? idPrefix(engine) : "";
  const raw = id ?? "";
  const short = (prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw).slice(0, 4);
  return engine ? `${engine} · ${short}` : short;
}
