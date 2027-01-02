/** Automations (#1201): the pure half of the page — words, summaries, and the form ↔ API mapping.
 *
 *  Everything the operator is asked to CONSENT to comes from the server (`scope_lines`,
 *  `scope_digest`, `widened`); nothing here re-derives a scope. What lives here is presentation
 *  (a state's word and tone, a cadence in words, the strip's counts) and the one mapping from the
 *  editor's flat form to the nested body the routes validate strictly — so a field the form does not
 *  own is never sent, and an unknown one can never be. */
import { ApiError } from "./api";
import { formatDate, formatTime, siteLocale } from "./i18n/format";
import { t } from "./i18n/runtime";
import { keep, said, type Said } from "./i18n/said";
import {
  engineInfo,
  familyOf,
  isActive,
  runsInTerminal,
} from "../app/engineRoster";
import type { ConnectorCatalog, ConnectorInstance } from "./connectors";
import { PLUGIN_IDS } from "../types/automations";
import type {
  ActionKind,
  Automation,
  AutomationAction,
  AutomationConfig,
  AutomationMessage,
  AutomationPolicy,
  AutomationRun,
  AutomationState,
  Autonomy,
  Cadence,
  ConditionOp,
  ConditionScalar,
  ConsentRequired,
  DeliveryMapping,
  MappedType,
  ResultClass,
  RunSummary,
  StripDay,
  Trigger,
  UnattendedEngine,
  Weekday,
  WebhookCondition,
  PluginAction,
  LedgerItem,
  PluginId,
  RunArg,
  RunEnv,
  RunOutputType,
  AutomationWarnAt,
} from "../types/automations";
import type { FlowTrigger } from "../types/automationFlow";
import type { Session, Template } from "../types/api";
import type { Specialist } from "../types/specialists";
import type { ShapeField, WebhookPreset } from "../types/webhooks";

/** A status tone, which is what decides the LED and the word's colour. `down` is ACTIVE failure
 *  only (docs/design.md §7); `degraded` is "needs you"; `idle` is off, skipped or unknown. */
export type Tone = "up" | "degraded" | "down" | "idle";

// Each word is a getter: read when it is shown, in the language active then (#2614).
export const STATE_WORD: Record<AutomationState, { word: string; tone: Tone }> =
  {
    enabled: { get word() { return t("automationText.state.enabled"); }, tone: "up" },
    paused: { get word() { return t("automationText.state.paused"); }, tone: "degraded" },
    needs_reapproval: { get word() { return t("automationText.state.needsReapproval"); }, tone: "degraded" },
    erroring: { get word() { return t("automationText.state.erroring"); }, tone: "down" },
    off: { get word() { return t("automationText.state.off"); }, tone: "idle" },
    expired: { get word() { return t("automationText.state.expired"); }, tone: "idle" },
    finished: { get word() { return t("automationText.state.finished"); }, tone: "idle" },
    unreadable: { get word() { return t("automationText.state.unreadable"); }, tone: "down" },
  };

export function stateWord(state: string): { word: string; tone: Tone } {
  return (
    STATE_WORD[state as AutomationState] ?? {
      word: state || t("automationText.state.unknown"),
      tone: "idle",
    }
  );
}

/** Whether an automation is waiting on the operator — the "why is something not running?" panel.
 *  A `check_note` (its inputs could not be checked just now) counts: it is why a slot did not run. */
export function needsYou(a: Automation): boolean {
  return (
    a.state === "paused" ||
    a.state === "needs_reapproval" ||
    a.state === "erroring" ||
    !!a.check_note
  );
}

/** An API refusal in the operator's words. The server's `detail` is kept; the status adds what it
 *  means for them: gone (404), too large (413), or not right now (503). */
export function errorWords(e: unknown, fallback?: string): string {
  return said(t, errorMessage(e, fallback ?? keep("automationText.error.generic")));
}

/** {@link errorWords} for state shown later (#2614): this module's own words are kept as messages
 *  (`keep`), the server's stay a plain string. */
export function errorMessage(e: unknown, fallback: Said = keep("automationText.error.generic")): Said {
  if (!(e instanceof ApiError))
    return e instanceof Error ? e.message : fallback;
  if (e.status === 404) return keep("automationText.error.gone");
  if (e.status === 413) return keep("automationText.error.tooLarge");
  if (e.status === 503) return keep("automationText.error.later", { message: e.message });
  return e.message || fallback;
}

/** The amber note a change's confirmation carries when a run already past its last check may
 *  still complete (`in_flight`). `""` when the change has no later effect to warn about. */
export function inFlightNote(
  r: { in_flight?: boolean; in_flight_detail?: string } | null,
): string {
  if (!r?.in_flight) return "";
  return t("automationText.inFlight.note", {
    detail: r.in_flight_detail || t("automationText.inFlight.default"),
  });
}

/** The words for one run's outcome. A run still `dispatching` has no outcome yet. `interrupted`
 *  is amber, not red: its outcome is UNKNOWN, which is a thing to look at, not a failure. */
export function outcomeWord(
  outcome: string,
  state?: string,
): { word: string; tone: Tone } {
  if (!outcome)
    return {
      // `queued` (#2422) waits for a free slot: grey like any wait, never red or amber.
      word:
        state === "dispatching"
          ? t("automationText.outcome.starting")
          : state === "queued"
            ? t("automationText.outcome.queued")
            : t("automationText.outcome.pending"),
      tone: "idle",
    };
  switch (outcome) {
    case "ok":
      return { word: t("automationText.outcome.ok"), tone: "up" };
    case "started":
      return { word: t("automationText.outcome.running"), tone: "idle" };
    case "review":
      return { word: t("automationText.outcome.review"), tone: "degraded" };
    case "failed":
      return { word: t("automationText.outcome.failed"), tone: "down" };
    case "refused":
      return { word: t("automationText.outcome.refused"), tone: "down" };
    case "interrupted":
      return { word: t("automationText.outcome.interrupted"), tone: "degraded" };
    case "skipped":
      return { word: t("automationText.outcome.skipped"), tone: "idle" };
    case "stopped":
      return { word: t("automationText.outcome.stopped"), tone: "idle" };
    case "partial":
      // Something may be sitting unsubmitted in front of the agent: an active failure to look at.
      return { word: t("automationText.outcome.partial"), tone: "down" };
    // Written only by the retired review loop (#2202, removed in #2222): its old runs still read.
    // `ignored` is a delivery deliberately not acted on (grey, like a skip); `capped` is an item's
    // last review used up (amber); `undelivered` a verdict that never reached its session (red).
    case "ignored":
      return { word: t("automationText.outcome.ignored"), tone: "idle" };
    case "capped":
      return { word: t("automationText.outcome.capped"), tone: "degraded" };
    case "undelivered":
      return { word: t("automationText.outcome.undelivered"), tone: "down" };
    default:
      return { word: outcome, tone: "idle" };
  }
}

/** The words beside the 14-day strip. They count RUNS, not days (#1201 mockups v2), so a day with
 *  three runs adds three and a mixed day is never hidden behind its worst square. */
export function stripWords(stats: Automation["stats"]): string {
  const parts: string[] = [];
  if (stats.ok) parts.push(t("automationText.strip.ok", { n: String(stats.ok) }));
  if (stats.failed) parts.push(t("automationText.strip.failed", { n: String(stats.failed) }));
  if (stats.skipped) parts.push(t("automationText.strip.skipped", { n: String(stats.skipped) }));
  if (stats.pending) parts.push(t("automationText.strip.pending", { n: String(stats.pending) }));
  return parts.length ? parts.join(" · ") : t("automationText.strip.none");
}

/** One square's accessible word: what the day's worst outcome was, or that nothing was due. */
export function dayWord(day: StripDay): string {
  const w: Record<ResultClass, () => string> = {
    ok: () => t("automationText.day.ok"),
    failed: () => t("automationText.day.failed"),
    skipped: () => t("automationText.day.skipped"),
    pending: () => t("automationText.day.pending"),
  };
  return t("automationText.day.line", {
    date: day.date,
    word: day.worst ? w[day.worst]() : t("automationText.day.nothing"),
  });
}

// ---- cadence and trigger words ---------------------------------------------------------------------

export const WEEKDAYS: Weekday[] = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
];
const DAY_NAME: Record<Weekday, () => string> = {
  mon: () => t("automationText.weekday.mon"),
  tue: () => t("automationText.weekday.tue"),
  wed: () => t("automationText.weekday.wed"),
  thu: () => t("automationText.weekday.thu"),
  fri: () => t("automationText.weekday.fri"),
  sat: () => t("automationText.weekday.sat"),
  sun: () => t("automationText.weekday.sun"),
};

/** A day of the month as an ordinal ("1st", "12th"). English's suffix is chosen here and passed as
 *  a `select`, so a language with one form ignores it. */
function ordinal(n: number): string {
  const suffix =
    n % 100 >= 11 && n % 100 <= 13
      ? "th"
      : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return t("automationText.cadence.ordinal", { suffix, n: String(n) });
}

export function cadenceWords(c: Cadence): string {
  switch (c.kind) {
    case "interval":
      return c.unit === "minutes"
        ? t("automationText.cadence.everyMin", { n: String(c.every) })
        : t("automationText.cadence.everyHour", { n: String(c.every) });
    case "daily":
      return t("automationText.cadence.daily", { time: c.time });
    case "weekly": {
      const days = WEEKDAYS.filter((d) => c.days.includes(d));
      if (days.length === 7) return t("automationText.cadence.daily", { time: c.time });
      if (days.join() === "mon,tue,wed,thu,fri") return t("automationText.cadence.weekdays", { time: c.time });
      if (days.join() === "sat,sun") return t("automationText.cadence.weekends", { time: c.time });
      return t("automationText.cadence.days", { days: days.map((d) => DAY_NAME[d]()).join(", "), time: c.time });
    }
    case "monthly":
      return t("automationText.cadence.monthly", { day: ordinal(c.day), time: c.time });
  }
}

/** A once's `at` (a local wall time in its own zone) in words — parsed, never reinterpreted in the
 *  browser's zone: "2026-10-01T09:00" is 09:00 in `tz`, whatever the viewer's clock says. */
export function onceWords(at: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2})$/.exec(at);
  if (!m) return at;
  const [, y, mo, d, hm] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  const wd = formatDate(date, { weekday: "short", timeZone: "UTC" }, siteLocale("GB"));
  const mon = formatDate(date, { month: "short", timeZone: "UTC" }, siteLocale("GB"));
  return `${wd} ${d} ${mon} ${y} ${hm}`;
}

export function triggerWords(tr: FlowTrigger | null): {
  label: string;
  detail: string;
} {
  if (!tr) return { label: t("automationText.trigger.unreadable"), detail: t("automationText.unreadableDetail") };
  if (tr.kind === "manual")
    return { label: t("automationText.trigger.manual"), detail: t("automationText.trigger.manualDetail") };
  if (tr.kind === "once")
    return { label: t("automationText.trigger.once"), detail: t("automationText.trigger.inZone", { when: onceWords(tr.at), tz: tr.tz }) };
  if (tr.kind === "webhook")
    return { label: t("automationText.trigger.webhook"), detail: t("automationText.trigger.webhookDetail") };
  return {
    label: t("automationText.trigger.schedule"),
    detail: t("automationText.trigger.inZone", { when: cadenceWords(tr.cadence), tz: tr.tz }),
  };
}

/** #2152: HQ plans missions, so a mission automation only creates a draft. The dispatch modes stay
 *  readable for an automation saved before that; the server refuses saving or running them. */
export const AUTONOMY_WORDS: Record<Autonomy, string> = {
  get propose() {
    return t("automationText.autonomy.propose");
  },
  get dispatch() {
    return t("automationText.autonomy.dispatch");
  },
  get dispatch_auto_choose() {
    return t("automationText.autonomy.dispatchAutoChoose");
  },
};

/** A stored action's gallery id: its kind, or its plugin's id (#2248 P2). */
export function actionIdOf(action: AutomationAction | null | undefined): ActionKind | undefined {
  if (!action) return undefined;
  return action.kind === "plugin" ? action.plugin : action.kind;
}

export function isPluginId(kind: string): kind is PluginId {
  return (PLUGIN_IDS as readonly string[]).includes(kind);
}

export function actionLabel(
  kind: ActionKind | "plugin" | undefined,
): string {
  if (kind === "send_message") return t("automationText.action.sendMessage");
  if (kind === "call_webhook") return t("automationText.action.callWebhook");
  if (kind === "publish_artifact") return t("automationText.action.publishArtifact");
  if (kind === "write_memory") return t("automationText.action.writeMemory");
  if (kind === "run_command") return t("automationText.action.runCommand");
  if (kind === "run_script") return t("automationText.action.runScript");
  if (kind === "close_session") return t("automationText.action.closeSession");
  if (kind === "run_playbook") return t("automationText.action.runPlaybook");
  if (kind === "start_mission") return t("automationText.action.startMission");
  if (kind === "start_session") return t("automationText.action.startSession");
  if (kind === "send_to_session") return t("automationText.action.sendToSession");
  if (kind === "tell_hq") return t("automationText.action.tellHq");
  return t("automationText.action.unreadable");
}

/** The last path component, for a folder shown in a narrow cell. */
export function baseName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

export function messageWords(
  m: AutomationMessage,
  templateName?: (id: string) => string,
): string {
  if ("text" in m) return t("automationText.message.plain");
  return t("automationText.message.template", { name: templateName ? templateName(m.template_id) : m.template_id });
}

/** Where the automation's work lands, for the line under its name. */
export function targetWords(
  action: AutomationAction | null,
  projectName: (id: string) => string,
): string {
  if (!action) return "";
  if (action.kind === "start_mission") return projectName(action.project_id);
  if (action.kind === "start_session") return baseName(action.folder);
  if (action.kind === "tell_hq") return t("automationText.target.notifications");
  if (action.kind === "plugin") return pluginTargetWords(action);
  return action.session_key;
}

/** The same target as `targetWords`, as a key that does not depend on the UI language: two
 *  automations share a key exactly when they share their target words in every language. The
 *  list's Project filter selects and compares by it and shows `targetWords` as the label, so a
 *  language switch keeps the chosen target (#2614, review on #2837). */
export function targetKey(
  action: AutomationAction | null,
  projectName: (id: string) => string,
): string {
  if (!action) return "";
  if (action.kind === "tell_hq") return "notifications";
  if (action.kind === "plugin") {
    const i = action.inputs;
    if (action.plugin === "send_message") return `message:${String(i.recipient ?? "")}`;
    if (action.plugin === "write_memory") return "memory";
    if (action.plugin === "close_session") return "closeSession";
    if (action.plugin === "run_playbook") return `playbook:${String(i.flow_id ?? "")}`;
    if (action.plugin === "run_command") {
      const first = (i.argv as RunArg[] | undefined)?.[0];
      if (!(first && "value" in first)) return "command";
    }
  }
  const words = targetWords(action, projectName);
  return words ? `data:${words}` : "";
}

function pluginTargetWords(action: PluginAction): string {
  const i = action.inputs;
  if (action.plugin === "send_message") return t("automationText.target.message", { recipient: String(i.recipient ?? "") });
  if (action.plugin === "call_webhook") return hostOf(String(i.destination ?? ""));
  if (action.plugin === "publish_artifact") return String(i.path ?? "");
  if (action.plugin === "write_memory") return t("automationText.target.memory");
  if (action.plugin === "run_command") {
    const first = (i.argv as RunArg[] | undefined)?.[0];
    return first && "value" in first ? baseName(first.value) : t("automationText.target.command");
  }
  if (action.plugin === "run_script") return String(i.script ?? "");
  if (action.plugin === "close_session") return t("automationText.target.closeSession");
  if (action.plugin === "run_playbook") return t("automationText.target.playbook", { flow: String(i.flow_id ?? "") });
  return action.plugin;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** One body field of "Call a webhook" as the wizard edits it (#2248 P2): a fixed value, or (on a
 *  webhook from the list) a typed value from the delivery. */
export interface BodyFieldDraft {
  name: string;
  value: string;
  /** Set when the value comes from the delivery. */
  map: MappingDraft | null;
}

export const BODY_FIELDS_MAX = 16;
const BODY_FIELD_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** The destination as the server will check it: https, a host, no user name or password, no
 *  fragment. The server's check at save is the authority (and it refuses private addresses). */
export function destinationProblem(url: string): string | null {
  const u = url.trim();
  if (!u) return t("automationForm.destination.missing");
  let p: URL;
  try {
    p = new URL(u);
  } catch {
    return t("automationForm.destination.invalid");
  }
  if (p.protocol !== "https:") return t("automationForm.destination.https");
  if (p.username || p.password) return t("automationForm.destination.credentials");
  if (p.hash) return t("automationForm.destination.fragment");
  return null;
}

/** The messengers a "Send a message" action may pick (#2248 P2): connector instances that can
 *  send NOW (switched on, tested, recipients bound — the server's `sendable`), with their saved
 *  recipients. The server's check at save is the authority. */
export function messengers(catalog: ConnectorCatalog | null): {
  instance: ConnectorInstance;
  label: string;
}[] {
  if (!catalog) return [];
  return catalog.instances
    .filter((i) => Array.isArray(i.recipients))
    .map((i) => ({
      instance: i,
      label: catalog.catalog.find((m) => m.id === i.manifest_id)?.label ?? i.manifest_id,
    }));
}

// ---- time words ----------------------------------------------------------------------------------

/** "in 9 h 12 min", "in 4 min", "due now". */
export function untilWords(at: number, nowS: number): string {
  const s = Math.round(at - nowS);
  if (s <= 30) return t("automationText.until.now");
  const m = Math.round(s / 60);
  if (m < 60) return t("automationText.until.min", { m: String(m) });
  const h = Math.floor(m / 60);
  if (h < 48)
    return m % 60
      ? t("automationText.until.hourMin", { h: String(h), m: String(m % 60) })
      : t("automationText.until.hour", { h: String(h) });
  return t("automationText.until.days", { d: String(Math.round(h / 24)) });
}

/** A time the viewer reads in their own zone: "03:00 today", "03:00 tomorrow", "Tue 29 Sep 03:00". */
export function whenWords(at: number, nowS: number): string {
  const d = new Date(at * 1000);
  const now = new Date(nowS * 1000);
  const hm = formatTime(d, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB"));
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  if (day(d) === day(now)) return t("automationText.when.today", { time: hm });
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (day(d) === day(tomorrow)) return t("automationText.when.tomorrow", { time: hm });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day(d) === day(yesterday)) return t("automationText.when.yesterday", { time: hm });
  const wd = formatDate(d, { weekday: "short", day: "2-digit", month: "short" }, siteLocale("GB"));
  return t("automationText.when.other", { day: wd, time: hm });
}

/** The "next run" cell: the time and a sub-line, or a dash and WHY nothing is scheduled. */
export function nextRunWords(
  a: Automation,
  nowS: number,
): { main: string; sub: string } {
  if (a.next_run)
    return {
      main: whenWords(a.next_run.at, nowS),
      sub: untilWords(a.next_run.at, nowS),
    };
  switch (a.state) {
    case "off":
      return {
        main: "—",
        sub: a.consented_at == null ? t("automationText.next.neverEnabled") : t("automationText.next.turnedOff"),
      };
    case "paused":
      return { main: "—", sub: a.paused_reason || t("automationText.next.paused") };
    case "needs_reapproval":
      return {
        main: "—",
        sub: a.reapproval_reason || t("automationText.next.reapproval"),
      };
    case "expired":
      return { main: "—", sub: t("automationText.next.expired") };
    case "finished":
      return { main: "—", sub: t("automationText.next.finished") };
    case "unreadable":
      return { main: "—", sub: t("automationText.unreadableDetail") };
    default:
      if (a.trigger?.kind === "webhook")
        return {
          main: t("automationText.next.onDelivery"),
          sub: t("automationText.next.onDeliverySub"),
        };
      return a.trigger?.kind === "manual"
        ? { main: t("automationText.next.onRunNow"), sub: t("automationText.next.noSchedule") }
        : { main: "—", sub: t("automationText.next.nothingDue") };
  }
}

/** Why this automation isn't running — the sentence the "why is something not running?" panel
 *  shows, built from the server's own reasons. */
export function whyNotRunning(a: Automation): string {
  const note = a.check_note ? t("automationText.why.sentence", { text: capital(a.check_note) }) : "";
  return [whyNotRunningState(a), note].filter(Boolean).join(" ");
}

function whyNotRunningState(a: Automation): string {
  if (a.state === "needs_reapproval")
    return t("automationText.why.reapproval", {
      reason: a.reapproval_reason || t("automationText.why.reapprovalDefault"),
    });
  if (a.state === "paused") {
    const reason = capital(a.paused_reason || t("automationText.why.pausedDefault"));
    return a.last_run?.reason
      ? t("automationText.why.pausedLast", { reason, last: a.last_run.reason })
      : t("automationText.why.sentence", { text: reason });
  }
  if (a.state === "erroring") {
    const values = {
      count: a.consecutive_failures,
      n: String(a.consecutive_failures),
      max: String(a.policy?.pause_after_failures ?? 3),
    };
    return a.last_run?.reason
      ? t("automationText.why.erroringLast", { ...values, reason: a.last_run.reason })
      : t("automationText.why.erroring", values);
  }
  return "";
}

function capital(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/** Whether Run now can be offered, and why not. The server refuses the same cases (409); this only
 *  keeps the button honest. */
export function runNowBlock(a: Automation, loopEnabled: boolean): string {
  // A webhook automation has no Run now: only a delivery fills its values.
  if (a.trigger?.kind === "webhook")
    return t("automationText.runNow.webhook");
  if (!loopEnabled) return t("automationText.runNow.loopOff");
  if (a.consented_at == null)
    return t("automationText.runNow.never");
  if (a.needs_reapproval) return t("automationText.runNow.reapproval");
  if (!a.enabled) return t("automationText.runNow.off");
  if (a.state === "unreadable") return t("automationText.runNow.unreadable");
  return "";
}

// ---- the run timeline ----------------------------------------------------------------------------

const STEP_WORDS: Record<string, () => string> = {
  claimed: () => t("automationText.step.claimed"),
  queued: () => t("automationText.step.queued"),
  kept: () => t("automationText.step.kept"),
  released: () => t("automationText.step.released"),
  recovery: () => t("automationText.step.recovery"),
  launching: () => t("automationText.step.launching"),
  session_ended: () => t("automationText.step.sessionEnded"),
  verdict: () => t("automationText.step.verdict"),
  skipped: () => t("automationText.step.skipped"),
  creating_mission: () => t("automationText.step.creatingMission"),
  sortie_launched: () => t("automationText.step.missionPlanned"),
  mission_created: () => t("automationText.step.missionCreated"),
  dispatched: () => t("automationText.step.dispatched"),
  auto_choose: () => t("automationText.step.autoChoose"),
  auto_choose_refused: () => t("automationText.step.autoChooseRefused"),
  launched: () => t("automationText.step.launched"),
  started: () => t("automationText.step.started"),
  briefed: () => t("automationText.step.briefed"),
  bound: () => t("automationText.step.bound"),
  ok: () => t("automationText.step.ok"),
  failed: () => t("automationText.step.failed"),
  refused: () => t("automationText.step.refused"),
  interrupted: () => t("automationText.step.interrupted"),
  review: () => t("automationText.step.review"),
  stopped: () => t("automationText.step.stopped"),
  partial: () => t("automationText.step.partial"),
  // #2651: the brief's turn ended in an error (a usage limit, a lost sign-in); its detail is what
  // the agent said. Shown here since a set-up workflow's page is its automation's (#2653).
  brief_failed: () => t("automationText.step.briefFailed"),
  brief_failed_noticed: () => t("automationText.step.briefFailedNoticed"),
};

export function stepWords(step: string): string {
  const words = Object.prototype.hasOwnProperty.call(STEP_WORDS, step) ? STEP_WORDS[step] : undefined;
  return words ? words() : step.replace(/_/g, " ");
}

export function runTriggerWords(r: RunSummary | AutomationRun): string {
  if (r.trigger === "manual") return t("automationText.runTrigger.manual");
  if (r.trigger === "webhook") return t("automationText.runTrigger.webhook");
  if (r.catch_up)
    return t("automationText.runTrigger.catchUp", { count: r.covered, n: String(r.covered) });
  return r.trigger === "once" ? t("automationText.runTrigger.once") : t("automationText.runTrigger.scheduled");
}

// ---- the editor's form ---------------------------------------------------------------------------

export type MessageMode = "text" | "template";

export interface EditorForm {
  name: string;
  triggerKind: "once" | "schedule" | "manual" | "webhook";
  onceAt: string;
  tz: string;
  cadenceKind: Cadence["kind"];
  every: number;
  unit: "minutes" | "hours";
  time: string;
  days: Weekday[];
  day: number;
  actionKind: ActionKind;
  projectId: string;
  autonomy: Autonomy;
  engine: string;
  folder: string;
  bypass: boolean;
  /** Close and archive the session once its first message is done (#2405). */
  closeWhenDone: boolean;
  sessionKey: string;
  messageMode: MessageMode;
  text: string;
  templateId: string;
  values: Record<string, string>;
  concurrency: AutomationPolicy["concurrency"];
  maxConcurrent: number;
  maxRunsPerDay: number;
  pauseAfterFailures: number;
  expiresAt: number | null;
  /** The webhook picked from Library → Webhooks (#2221), or "" while none is. */
  webhookId: string;
  /** Which deliveries it acts on (#2221 P2): all must hold; empty = every signed delivery. */
  when: ConditionDraft[];
  /** Template fields filled from the delivery, by field name (#2221 P2). */
  fromDelivery: Record<string, MappingDraft>;
  /** "Run once per" (#2222): delivery fields whose values, together, make a run's claim. */
  oncePer: string[];
  /** The pull request reviews block: the reviewer's account and what it is used for. */
  reviewer: string;
  reviewVerdict: boolean;
  /** A stored `done_when` the block did not write: kept as it is, never edited. */
  doneWhenKept: DoneWhen | null;
  /** "Run as a specialist" (#2222): the chosen specialist and the version it pins, or "" / null. */
  specialistId: string;
  specialistVersion: number | null;
  // "Send a message" (#2248 P2): a messenger connector and one of its saved recipients.
  connector: string;
  recipient: string;
  // "Call a webhook" (#2248 P2): the https destination, private addresses, the body's fields.
  destination: string;
  allowPrivate: boolean;
  bodyFields: BodyFieldDraft[];
  // "Publish an artifact" (#2248 P2): a path inside the project's folder (`projectId`), and the
  // artifact's title and why line, each fixed or (on a webhook) from the delivery.
  artifactPath: string;
  artifactTitle: string;
  artifactWhy: string;
  lineMaps: { title: MappingDraft | null; why: MappingDraft | null };
  // "Write a memory note" (#2248 P2): the note's title; its project is `projectId`, its text the
  // message (text or template, as for the five).
  noteTitle: string;
  // "Run a command" / "Run a script" (#2248 P3): the program (a command's argv[0], always fixed) or
  // the script inside the project's folder (`projectId`), the further arguments and variables (each
  // fixed or one typed value from the delivery), the time limit and the declared output fields.
  runProgram: string;
  runScript: string;
  runArgs: RunArgDraft[];
  runEnv: RunEnvDraft[];
  runTimeout: number;
  runOutputs: RunOutputDraft[];
  // "Close a session" (#2489): the automation whose sessions it closes, and where each of ITS
  // delivered fields is in this delivery. Only the fields that are part of the match are here.
  closeFrom: string;
  closeMatch: Record<string, MappingDraft>;
  // "Run a playbook" (#2221 P3): the procedure of the project's deployed playbook (`projectId`),
  // the specialist version for each of its agent steps (proposed by the server's read), who
  // approves each run, and (on a webhook) the item a run is about: where its repository and number
  // are in the delivery, the repository addresses allowed, and how many runs one item may have.
  playFlow: string;
  playTeam: Record<string, { id: string; version: number }>;
  playStart: PlayStart;
  playItem: PlayItem;
  playRepos: string;
  playRepoPath: string;
  playNumberPath: string;
  playRevisionPath: string;
  playVariable: string;
  playPerItem: number;
  /** Events that only wake the run going for their item, and never start one. */
  playWake: ConditionDraft[];
  /** Who closes each run's mission: you (the default), or the mission itself once it is finished. */
  playClose: PlayClose;
}

export type PlayClose = "operator" | "routine";
export type PlayStart = "approval" | "unattended";
export type PlayItem = "" | "pull_request" | "issue";
export const PLAY_PER_ITEM_DEFAULT = 4;
export const PLAY_PER_ITEM_MAX = 20;
/** An unattended playbook run's automation expires at most this many days ahead. */
export const PLAY_UNATTENDED_DAYS = 30;
/** Where a forge's delivery names the item, by kind: the defaults the form starts from. */
export const PLAY_PATHS: Record<Exclude<PlayItem, "">, { number: string; revision: string }> = {
  pull_request: { number: "pull_request.number", revision: "pull_request.head.sha" },
  issue: { number: "issue.number", revision: "" },
};

/** One ledger item's state in words: whether a run is going, how its last ended, how many. */
export function ledgerWords(i: Pick<LedgerItem, "state" | "outcome" | "sorties">): string {
  const runs = { count: i.sorties, n: String(i.sorties) };
  if (i.state === "unknown") return t("automationText.ledger.unknown", runs);
  if (i.state === "open")
    return i.outcome === "review"
      ? t("automationText.ledger.review", runs)
      : t("automationText.ledger.going", runs);
  const ended: Record<string, () => string> = {
    ok: () => t("automationText.ledger.ok"),
    failed: () => t("automationText.ledger.failed"),
    refused: () => t("automationText.ledger.refused"),
    skipped: () => t("automationText.ledger.skipped"),
    stopped: () => t("automationText.ledger.stopped"),
    cleared: () => t("automationText.ledger.cleared"),
  };
  const word = Object.prototype.hasOwnProperty.call(ended, i.outcome) ? ended[i.outcome]() : undefined;
  return t("automationText.ledger.ended", { ...runs, outcome: word ?? (i.outcome || t("automationText.ledger.default")) });
}

/** The repository addresses of the form, one per line, as written (trimmed, no empties). */
export function playRepos(f: EditorForm): string[] {
  return f.playRepos
    .split(/\n/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** A repository's web address as the server takes it: https://host/owner/name, nothing else. */
export function validRepoAddress(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  if (u.username || u.password || u.search || u.hash) return false;
  const segs = u.pathname.replace(/^\/+|\/+$/g, "").split("/");
  return segs.length >= 2 && segs.every(Boolean) && /^[A-Za-z0-9 _.,:;/#@()+-]*$/.test(raw);
}

/** One argument row of a run-local action (#2248 P3). `option` keeps the NEXT row fixed too. */
export interface RunArgDraft {
  value: string;
  option: boolean;
  map: MappingDraft | null;
}
export interface RunEnvDraft {
  name: string;
  value: string;
  map: MappingDraft | null;
}
export interface RunOutputDraft {
  name: string;
  type: RunOutputType;
}
/** The server's bounds (`actions/run_local.py`). */
export const RUN_ARGS_MAX = 31; // argv holds at most 32, the program included
export const RUN_ENV_MAX = 16;
export const RUN_OUTPUTS_MAX = 8;
export const RUN_TIMEOUT_DEFAULT = 5;
export const RUN_TIMEOUT_MAX = 30;
export const RUN_OUTPUT_TYPE_WORDS: Record<RunOutputType, string> = {
  get number() {
    return t("automationText.type.number");
  },
  get text() {
    return t("automationText.type.text");
  },
  get yes_no() {
    return t("automationText.type.yesNo");
  },
};
const RUN_ENV_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RUN_ENV_FIXED = ["HOME", "LANG", "PATH", "TERM"];
const RUN_PROGRAM_RE = /^[A-Za-z0-9._+-]{1,128}$/;
const RUN_OUTPUT_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** A fixed row a program reads as an option: marked so, or starting with `-` (exactly `--` ends the
 *  options and is not one). The row after it is always fixed (#2279 review; the server decides). */
export function runArgIsOption(a: RunArgDraft | undefined, hook: boolean): boolean {
  if (!a || (a.map && hook)) return false;
  return a.option || (a.value.startsWith("-") && a.value !== "--");
}

/** The delivery field an argument row or a variable fills (a `from_delivery` key). */
export function runArgField(i: number): string {
  return `arg_${i + 1}`;
}
export function runEnvField(name: string): string {
  return `env_${name.toLowerCase()}`.slice(0, 32);
}

/** A condition as the wizard edits it. Each value is its own element with its OWN type, kept as
 *  TEXT so a half-typed value is never re-rendered under the operator's cursor; `conditionBody`
 *  types each. One element for `is`, `is_not` and `contains`, one per value for `one_of`. Never a
 *  joined string: a value may hold a comma, and a list may mix numbers, texts and yes/no. */
export interface ConditionDraft {
  path: string;
  op: ConditionOp;
  values: ValueDraft[];
}
export interface ValueDraft {
  text: string;
  type: ConditionValueType;
  /** A row the operator added and has not typed into yet. Only this is "missing": an EMPTY text
   *  is a value the server accepts (`is ""`), and one loaded from a stored automation is kept. */
  unset?: true;
}
export type ConditionValueType = "text" | "number" | "yes_no";

/** A template field mapped from the delivery, as the wizard edits it: one element per allowed
 *  choice, never joined (a choice may hold a comma). */
export interface MappingDraft {
  path: string;
  type: MappedType;
  choices: string[];
}

export function blankForm(tz: string): EditorForm {
  return {
    name: "",
    triggerKind: "schedule",
    onceAt: "",
    tz,
    cadenceKind: "daily",
    every: 30,
    unit: "minutes",
    time: "03:00",
    days: ["mon", "tue", "wed", "thu", "fri"],
    day: 1,
    actionKind: "start_mission",
    projectId: "",
    autonomy: "propose",
    engine: "",
    folder: "",
    bypass: false,
    closeWhenDone: false,
    sessionKey: "",
    messageMode: "text",
    text: "",
    templateId: "",
    values: {},
    concurrency: "skip",
    maxConcurrent: 2,
    maxRunsPerDay: 48,
    pauseAfterFailures: 3,
    expiresAt: null,
    webhookId: "",
    when: [],
    fromDelivery: {},
    oncePer: [],
    reviewer: "",
    reviewVerdict: false,
    doneWhenKept: null,
    specialistId: "",
    specialistVersion: null,
    connector: "",
    recipient: "",
    destination: "",
    allowPrivate: false,
    bodyFields: [],
    artifactPath: "",
    artifactTitle: "",
    artifactWhy: "",
    lineMaps: { title: null, why: null },
    noteTitle: "",
    runProgram: "",
    runScript: "",
    runArgs: [],
    runEnv: [],
    runTimeout: RUN_TIMEOUT_DEFAULT,
    runOutputs: [],
    closeFrom: "",
    closeMatch: {},
    playFlow: "",
    playTeam: {},
    playStart: "approval",
    playItem: "",
    playRepos: "",
    playRepoPath: "repository.html_url",
    playNumberPath: PLAY_PATHS.pull_request.number,
    playRevisionPath: PLAY_PATHS.pull_request.revision,
    playVariable: "",
    playPerItem: PLAY_PER_ITEM_DEFAULT,
    playWake: [],
    playClose: "operator",
  };
}

/** What a trigger may start (#2221 P2, mirroring `automations.validate_config`):
 *
 *  - a webhook from the list starts a session, a message to a session, a message to HQ
 *    (`tell_hq`) or a plugin that allows it — never a mission (that is a later phase);
 *  - conditions and values from the delivery go only with a webhook from the list.
 *
 *  Choosing a side that the other can't pair with moves the other to the nearest choice that can,
 *  so the form never holds a pairing the server refuses. */
export function withTrigger(
  f: EditorForm,
  kind: EditorForm["triggerKind"],
): EditorForm {
  if (kind === f.triggerKind) return f;
  if (kind === "webhook") {
    const next: EditorForm = { ...f, triggerKind: kind };
    // A webhook never starts a mission: a session is the nearest it can start.
    if (f.actionKind === "start_mission") next.actionKind = "start_session";
    return next;
  }
  const next: EditorForm = { ...f, triggerKind: kind, when: [], fromDelivery: {}, oncePer: [] };
  // Closing a session needs a delivery: it names the item (#2489).
  if (f.actionKind === "close_session") next.actionKind = "start_session";
  // A playbook run per item needs a delivery too (#2221 P3): without one it runs for no item.
  next.playItem = "";
  next.playWake = [];
  return next;
}

export function withAction(
  f: EditorForm,
  kind: EditorForm["actionKind"],
): EditorForm {
  if (kind === f.actionKind) return f;
  let next: EditorForm = { ...f, actionKind: kind };
  // A mission can't be webhook-started.
  if (next.triggerKind === "webhook" && kind === "start_mission") {
    const blank = blankForm(f.tz);
    next = { ...next, triggerKind: blank.triggerKind, when: [], fromDelivery: {}, oncePer: [] };
  }
  return next;
}

/** The form with a stored trigger in it. */
export function withStoredTrigger(form: EditorForm, t: Trigger): EditorForm {
  const f = { ...form };
  f.triggerKind = t.kind;
  if (t.kind === "once") {
    f.onceAt = t.at;
    f.tz = t.tz;
  } else if (t.kind === "webhook") {
    f.webhookId = t.webhook_id;
    f.when = (t.when ?? []).map(conditionDraft);
    f.oncePer = [...(t.once_per ?? [])];
    const verdictOf = t.done_when ? reviewerOfDoneWhen(t.done_when, t.once_per ?? []) : "";
    f.reviewer = verdictOf;
    f.reviewVerdict = !!verdictOf;
    f.doneWhenKept = t.done_when && !f.reviewVerdict ? t.done_when : null;
  } else if (t.kind === "schedule") {
    f.tz = t.tz;
    const c = t.cadence;
    f.cadenceKind = c.kind;
    if (c.kind === "interval") {
      f.every = c.every;
      f.unit = c.unit;
    } else {
      f.time = c.time;
      if (c.kind === "weekly") f.days = [...c.days];
      if (c.kind === "monthly") f.day = c.day;
    }
  }
  return f;
}

/** A stored automation as the editor's form. Fields the stored action does not carry keep the
 *  blank form's values, so switching the action kind in the editor starts from a sane default. */
export function formFromAutomation(a: Automation, tz: string): EditorForm {
  const blank = blankForm(tz);
  const f = a.trigger ? withStoredTrigger(blank, a.trigger) : blank;
  f.name = a.name;
  const act = a.action;
  if (act?.kind === "plugin") {
    f.actionKind = act.plugin;
    const i = act.inputs;
    if (act.plugin === "send_message") {
      f.connector = String(i.connector ?? "");
      f.recipient = String(i.recipient ?? "");
    }
    if (act.plugin === "call_webhook") {
      f.destination = String(i.destination ?? "");
      f.allowPrivate = i.allow_private === true;
      const fixed = (i.fields ?? {}) as Record<string, string>;
      f.bodyFields = [
        ...Object.entries(fixed).map(([name, value]) => ({ name, value: String(value), map: null })),
        ...Object.entries(act.from_delivery ?? {}).map(([name, m]) => ({
          name,
          value: "",
          map: { path: m.path, type: m.type, choices: [...(m.choices ?? [])] },
        })),
      ].sort((x, y) => x.name.localeCompare(y.name));
    }
    if (act.plugin === "close_session") {
      f.closeFrom = String(i.automation_id ?? "");
      for (const [name, m] of Object.entries(act.from_delivery ?? {}))
        f.closeMatch[name] = { path: m.path, type: m.type, choices: [...(m.choices ?? [])] };
    }
    if (act.plugin === "write_memory") {
      f.projectId = String(i.project_id ?? "");
      f.noteTitle = String(i.title ?? "");
    }
    if (act.plugin === "run_playbook") {
      const m = act.from_delivery ?? {};
      f.projectId = String(i.project_id ?? "");
      f.playFlow = String(i.flow_id ?? "");
      f.playTeam = { ...((i.team ?? {}) as EditorForm["playTeam"]) };
      f.playStart = i.start === "unattended" ? "unattended" : "approval";
      f.playItem = i.item === "pull_request" || i.item === "issue" ? i.item : "";
      f.playVariable = String(i.variable ?? "");
      f.playPerItem = Number(i.per_item ?? PLAY_PER_ITEM_DEFAULT);
      f.playClose = i.close === "routine" ? "routine" : "operator";
      f.bypass = i.bypass === true;
      f.playWake = ((i.wake_when ?? []) as WebhookCondition[]).map(conditionDraft);
      if (f.playItem) {
        f.playRepos = (m.repo?.choices ?? []).join("\n");
        f.playRepoPath = m.repo?.path ?? "";
        f.playNumberPath = m.number?.path ?? "";
        f.playRevisionPath = m.revision?.path ?? "";
      }
    }
    if (act.plugin === "run_command" || act.plugin === "run_script") {
      const draftOf = (field: string): MappingDraft | null => {
        const m = act.from_delivery?.[field];
        return m ? { path: m.path, type: m.type, choices: [...(m.choices ?? [])] } : null;
      };
      f.projectId = String(i.project_id ?? "");
      const argv = ((act.plugin === "run_command" ? i.argv : i.args) ?? []) as RunArg[];
      const rest = act.plugin === "run_command" ? argv.slice(1) : argv;
      const first = argv[0];
      f.runProgram = act.plugin === "run_command" && first && "value" in first ? first.value : "";
      f.runScript = String(i.script ?? "");
      f.runArgs = rest.map((a) =>
        "from" in a
          ? { value: "", option: false, map: draftOf(a.from) }
          : { value: a.value, option: a.option === true, map: null },
      );
      f.runEnv = ((i.env ?? []) as RunEnv[]).map((e) =>
        "from" in e
          ? { name: e.name, value: "", map: draftOf(e.from) }
          : { name: e.name, value: e.value, map: null },
      );
      f.runTimeout = Number(i.timeout_minutes ?? RUN_TIMEOUT_DEFAULT);
      f.runOutputs = Object.entries((i.outputs ?? {}) as Record<string, RunOutputType>).map(
        ([name, type]) => ({ name, type }),
      );
    }
    if (act.plugin === "publish_artifact") {
      f.projectId = String(i.project_id ?? "");
      f.artifactPath = String(i.path ?? "");
      f.artifactTitle = String(i.title ?? "");
      f.artifactWhy = String(i.why ?? "");
      for (const k of ["title", "why"] as const) {
        const m = act.from_delivery?.[k];
        f.lineMaps[k] = m ? { path: m.path, type: m.type, choices: [...(m.choices ?? [])] } : null;
      }
    }
    const msg = i.message as AutomationMessage | undefined;
    if (msg && "text" in msg) {
      f.messageMode = "text";
      f.text = msg.text;
    } else if (msg) {
      f.messageMode = "template";
      f.templateId = msg.template_id;
      f.values = { ...msg.values };
    }
    if (msg)
      for (const [field, m] of Object.entries(act.from_delivery ?? {}))
        f.fromDelivery[field] = { path: m.path, type: m.type, choices: [...(m.choices ?? [])] };
  } else if (act) {
    f.actionKind = act.kind;
    const msg = act.kind === "start_mission" ? act.instruction : act.message;
    if ("text" in msg) {
      f.messageMode = "text";
      f.text = msg.text;
    } else {
      f.messageMode = "template";
      f.templateId = msg.template_id;
      f.values = { ...msg.values };
      for (const [field, m] of Object.entries(msg.from_delivery ?? {}))
        f.fromDelivery[field] = {
          path: m.path,
          type: m.type,
          choices: [...(m.choices ?? [])],
        };
    }
    if (act.kind === "start_mission") {
      f.projectId = act.project_id;
      f.autonomy = act.autonomy;
      f.bypass = act.bypass === true;
    } else if (act.kind === "start_session") {
      f.engine = act.engine;
      f.folder = act.folder;
      f.bypass = act.bypass;
      f.closeWhenDone = act.close_when_done === true;
      f.specialistId = act.specialist?.specialist_id ?? "";
      f.specialistVersion = act.specialist?.version ?? null;
    } else if (act.kind === "send_to_session") {
      f.sessionKey = act.session_key;
    }
  }
  const p = a.policy;
  if (p) {
    f.concurrency = p.concurrency;
    f.maxConcurrent = p.max_concurrent;
    f.maxRunsPerDay = p.max_runs_per_day;
    f.pauseAfterFailures = p.pause_after_failures;
    f.expiresAt = p.expires_at;
  }
  return f;
}

/** Whether this form takes values and conditions from a delivery: a webhook from the list. */
export function fromListHook(f: EditorForm): boolean {
  return f.triggerKind === "webhook";
}

function formMessage(f: EditorForm): AutomationMessage {
  if (f.messageMode === "text") return { text: f.text };
  const mapped = fromListHook(f) ? mappingBody(f.fromDelivery) : {};
  // Only the fields the operator typed: a library field takes its value from the library at run
  // time, and the server refuses a value sent for one. A mapped field never has a fixed value.
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(f.values))
    if (v !== "" && !(k in mapped)) values[k] = v;
  return Object.keys(mapped).length
    ? { template_id: f.templateId, values, from_delivery: mapped }
    : { template_id: f.templateId, values };
}

export function formTrigger(f: EditorForm): Trigger {
  if (f.triggerKind === "manual") return { kind: "manual" };
  if (f.triggerKind === "webhook") {
    // Each key is omitted when empty, so a stored trigger keeps its exact shape (and receipt).
    const when = f.when.map(conditionBody);
    const oncePer = f.oncePer.map((x) => x.trim()).filter(Boolean);
    return {
      kind: "webhook",
      webhook_id: f.webhookId,
      ...(when.length ? { when } : {}),
      ...(oncePer.length ? { once_per: oncePer } : {}),
      ...reviewTrigger(f, oncePer),
    };
  }
  if (f.triggerKind === "once") return { kind: "once", at: f.onceAt, tz: f.tz };
  let cadence: Cadence;
  if (f.cadenceKind === "interval")
    cadence = { kind: "interval", every: f.every, unit: f.unit };
  else if (f.cadenceKind === "daily") cadence = { kind: "daily", time: f.time };
  else if (f.cadenceKind === "weekly")
    cadence = {
      kind: "weekly",
      days: WEEKDAYS.filter((d) => f.days.includes(d)),
      time: f.time,
    };
  else cadence = { kind: "monthly", day: f.day, time: f.time };
  return { kind: "schedule", cadence, tz: f.tz };
}

/** A plugin action (#2248 P2): its inputs, and what a delivery fills on the ACTION (never inside
 *  the message), exactly the fields the server's strict validator accepts. */
function formPlugin(f: EditorForm, plugin: PluginId): PluginAction {
  if (plugin === "run_command" || plugin === "run_script") return formRunLocal(f, plugin);
  if (plugin === "run_playbook") {
    const inputs: Record<string, unknown> = {
      project_id: f.projectId,
      flow_id: f.playFlow,
      team: f.playTeam,
      start: f.playStart,
    };
    // The default is stored as absent, as the server stores it.
    if (f.playClose === "routine") inputs.close = "routine";
    if (f.bypass) inputs.bypass = true;
    const out: PluginAction = { kind: "plugin", plugin, version: 1, inputs };
    if (!fromListHook(f) || !f.playItem) return out;
    inputs.item = f.playItem;
    inputs.per_item = f.playPerItem;
    if (f.playItem === "pull_request" && f.playVariable) inputs.variable = f.playVariable;
    if (f.playWake.length) inputs.wake_when = f.playWake.map(conditionBody);
    const mapped: Record<string, DeliveryMapping> = {
      repo: { path: f.playRepoPath.trim(), type: "choice", choices: playRepos(f) },
      number: { path: f.playNumberPath.trim(), type: "number" },
    };
    if (f.playRevisionPath.trim())
      mapped.revision = { path: f.playRevisionPath.trim(), type: "text" };
    return { ...out, from_delivery: mapped };
  }
  if (plugin === "close_session")
    return {
      kind: "plugin",
      plugin,
      version: 1,
      inputs: { automation_id: f.closeFrom },
      from_delivery: mappingBody(f.closeMatch),
    };
  if (plugin === "publish_artifact") {
    const drafts: Record<string, MappingDraft> = {};
    const hook = fromListHook(f);
    if (hook && f.lineMaps.title) drafts.title = f.lineMaps.title;
    if (hook && f.lineMaps.why) drafts.why = f.lineMaps.why;
    const inputs: Record<string, unknown> = {
      project_id: f.projectId,
      path: f.artifactPath.trim(),
      title: drafts.title ? "" : f.artifactTitle.trim(),
      why: drafts.why ? "" : f.artifactWhy.trim(),
    };
    const mapped = mappingBody(drafts);
    const out: PluginAction = { kind: "plugin", plugin, version: 1, inputs };
    return Object.keys(mapped).length ? { ...out, from_delivery: mapped } : out;
  }
  if (plugin === "call_webhook") {
    const fields: Record<string, string> = {};
    const drafts: Record<string, MappingDraft> = {};
    for (const b of f.bodyFields) {
      if (b.map && fromListHook(f)) drafts[b.name] = b.map;
      else if (!b.map) fields[b.name] = b.value;
    }
    const mappedBody = mappingBody(drafts);
    const out: PluginAction = {
      kind: "plugin",
      plugin,
      version: 1,
      inputs: { destination: f.destination.trim(), allow_private: f.allowPrivate, fields },
    };
    return Object.keys(mappedBody).length ? { ...out, from_delivery: mappedBody } : out;
  }
  const { from_delivery: mapped, ...message } = formMessage(f) as AutomationMessage & {
    from_delivery?: Record<string, DeliveryMapping>;
  };
  const inputs: Record<string, unknown> =
    plugin === "write_memory"
      ? { project_id: f.projectId, title: f.noteTitle.trim(), message }
      : { connector: f.connector, recipient: f.recipient, message };
  const out: PluginAction = { kind: "plugin", plugin, version: 1, inputs };
  return mapped && Object.keys(mapped).length ? { ...out, from_delivery: mapped } : out;
}

/** "Run a command" / "Run a script" (#2248 P3): every row exactly as the operator wrote it; a row
 *  from the delivery is `{from}` naming its own field, so a value is always ONE whole argument. */
function formRunLocal(f: EditorForm, plugin: "run_command" | "run_script"): PluginAction {
  const hook = fromListHook(f);
  const drafts: Record<string, MappingDraft> = {};
  const args: RunArg[] = f.runArgs.map((a, i) => {
    if (a.map && hook) {
      drafts[runArgField(i)] = a.map;
      return { from: runArgField(i) };
    }
    return a.option ? { value: a.value, option: true } : { value: a.value };
  });
  const env: RunEnv[] = f.runEnv.map((e) => {
    if (e.map && hook) {
      drafts[runEnvField(e.name)] = e.map;
      return { name: e.name, from: runEnvField(e.name) };
    }
    return { name: e.name, value: e.value };
  });
  const outputs: Record<string, RunOutputType> = {};
  for (const o of f.runOutputs) outputs[o.name.trim()] = o.type;
  const common = { env, timeout_minutes: f.runTimeout, outputs };
  const inputs: Record<string, unknown> =
    plugin === "run_command"
      ? { project_id: f.projectId, argv: [{ value: f.runProgram.trim() }, ...args], ...common }
      : { project_id: f.projectId, script: f.runScript.trim(), args, ...common };
  const mapped = mappingBody(drafts);
  const out: PluginAction = { kind: "plugin", plugin, version: 1, inputs };
  return Object.keys(mapped).length ? { ...out, from_delivery: mapped } : out;
}

/** What is wrong with a run-local action's draft, in the wizard's words (the server decides). */
function runLocalProblems(f: EditorForm): string[] {
  const out: string[] = [];
  const hook = fromListHook(f);
  if (!f.projectId) out.push(t("automationForm.chooseProject"));
  if (f.actionKind === "run_command") {
    const p = f.runProgram.trim();
    if (!p) out.push(t("automationForm.run.noProgram"));
    else if (!(p.startsWith("/") || RUN_PROGRAM_RE.test(p)))
      out.push(t("automationForm.run.badProgram"));
  } else {
    const p = f.runScript.trim();
    if (!p) out.push(t("automationForm.run.noScript"));
    else if (p.startsWith("/") || p.startsWith("~"))
      out.push(t("automationForm.run.scriptInside"));
    else if (p.split("/").some((s) => s === ".." || s.startsWith(".")))
      out.push(t("automationForm.run.scriptHidden"));
  }
  if (f.runArgs.length > RUN_ARGS_MAX) out.push(t("automationForm.run.argsMax", { max: String(RUN_ARGS_MAX) }));
  f.runArgs.forEach((a, i) => {
    const prev = f.runArgs[i - 1];
    const fromDelivery = a.map && hook;
    const n = String(i + 1);
    if (fromDelivery && runArgIsOption(prev, hook))
      out.push(
        prev!.value
          ? t("automationForm.run.argOptionValue", { n, option: prev!.value })
          : t("automationForm.run.argOptionValueBefore", { n }),
      );
    if (fromDelivery && !validPath(a.map!.path)) out.push(t("automationForm.run.argPath", { n }));
    if (a.option && fromDelivery) out.push(t("automationForm.run.argOptionFixed", { n }));
  });
  const names = f.runEnv.map((e) => e.name);
  if (names.length > RUN_ENV_MAX) out.push(t("automationForm.run.envMax", { max: String(RUN_ENV_MAX) }));
  if (names.some((n) => !RUN_ENV_RE.test(n)))
    out.push(t("automationForm.run.envName"));
  if (names.some((n) => RUN_ENV_FIXED.includes(n)))
    out.push(t("automationForm.run.envFixed"));
  if (new Set(names).size !== names.length) out.push(t("automationForm.run.envSame"));
  for (const e of f.runEnv)
    if (e.map && hook && !validPath(e.map.path))
      out.push(
        e.name
          ? t("automationForm.fieldPath", { field: e.name })
          : t("automationForm.run.envPathUnnamed"),
      );
  if (!Number.isInteger(f.runTimeout) || f.runTimeout < 1 || f.runTimeout > RUN_TIMEOUT_MAX)
    out.push(t("automationForm.run.timeout", { max: String(RUN_TIMEOUT_MAX) }));
  const outs = f.runOutputs.map((o) => o.name.trim());
  if (outs.length > RUN_OUTPUTS_MAX) out.push(t("automationForm.run.outputsMax", { max: String(RUN_OUTPUTS_MAX) }));
  if (outs.some((n) => !RUN_OUTPUT_RE.test(n) || n === "exit_code"))
    out.push(t("automationForm.run.outputName"));
  if (new Set(outs).size !== outs.length) out.push(t("automationForm.run.outputSame"));
  return out;
}

/** Whether an action starts agents, so that the form's `bypass` applies to it (#3022). */
export function startsAgents(kind: EditorForm["actionKind"]): boolean {
  return kind === "start_session" || kind === "start_mission" || kind === "run_playbook";
}

export function formAction(f: EditorForm): AutomationAction {
  if (isPluginId(f.actionKind)) return formPlugin(f, f.actionKind);
  const message = formMessage(f);
  if (f.actionKind === "start_mission")
    return {
      kind: "start_mission",
      project_id: f.projectId,
      instruction: message,
      autonomy: f.autonomy,
      // Sent only when chosen, so an action without it keeps its exact shape (#3022).
      ...(f.bypass ? { bypass: true } : {}),
    };
  if (f.actionKind === "start_session")
    // `model` is fixed to null until #1189: the server refuses any other value.
    return {
      kind: "start_session",
      engine: f.engine,
      model: null,
      folder: f.folder,
      bypass: f.bypass,
      message,
      // Sent only when chosen, so an action without it keeps its exact shape (#2405).
      ...(f.closeWhenDone ? { close_when_done: true } : {}),
      // Omitted when none is chosen, so an action without one keeps its exact shape (#2222).
      ...(f.specialistId && f.specialistVersion
        ? { specialist: { specialist_id: f.specialistId, version: f.specialistVersion } }
        : {}),
    };
  // A message to HQ (#2221): the message only — it has no target, agent or permissions.
  if (f.actionKind === "tell_hq") return { kind: "tell_hq", message };
  return { kind: "send_to_session", session_key: f.sessionKey, message };
}

/** The whole create/patch body. The policy is sent in full, so what the operator sees in the
 *  Limits section is what is stored. */
export function bodyFromForm(f: EditorForm): AutomationConfig {
  const policy: Partial<AutomationPolicy> = {
    concurrency: f.concurrency,
    max_runs_per_day: f.maxRunsPerDay,
    pause_after_failures: f.pauseAfterFailures,
    expires_at: f.expiresAt,
  };
  if (f.concurrency === "allow") policy.max_concurrent = f.maxConcurrent;
  return {
    name: f.name.trim(),
    trigger: formTrigger(f),
    action: formAction(f),
    policy,
  };
}

/** What the form still needs before Save can be pressed — client-side only for fields whose
 *  absence would make the server's refusal unhelpful. The server validates everything. In the
 *  wizard's step order, the name (asked last) first. */
export function formProblems(f: EditorForm): string[] {
  const by = stepProblems(f);
  return [...by.review, ...by.when, ...by.events, ...by.what, ...by.limits];
}

/** The problems that hold each wizard step (#2221 P2b). */
export function stepProblems(f: EditorForm): Record<WizardStepId, string[]> {
  return {
    when: whenProblems(f),
    events: eventsProblems(f),
    what: whatProblems(f),
    limits: limitsProblems(f),
    review: f.name.trim() ? [] : [t("automationForm.giveName")],
  };
}

function whenProblems(f: EditorForm): string[] {
  const out: string[] = [];
  if (f.triggerKind === "once" && !f.onceAt) out.push(t("automationForm.when.chooseTime"));
  if (
    f.triggerKind === "schedule" &&
    f.cadenceKind === "weekly" &&
    !f.days.length
  )
    out.push(t("automationForm.when.chooseDay"));
  if (fromListHook(f) && !f.webhookId) out.push(t("automationForm.when.pickWebhook"));
  return out;
}

/** At most this many fields make a "Run once per" key (server: `webhook_events.ONCE_PER_MAX`). */
export const ONCE_PER_MAX = 8;

type HookTrigger = Extract<Trigger, { kind: "webhook" }>;
export type DoneWhen = NonNullable<HookTrigger["done_when"]>;

/** The fields that name one pull request revision, when the last delivery has them: a push, a new
 *  base and an edited title or description each make a new one (#2481). */
export const PR_REVISION = [
  "repository.full_name",
  "pull_request.number",
  "pull_request.head.sha",
  "pull_request.title",
  "pull_request.body",
  "pull_request.base.ref",
];
/** A forge account, as both forges allow it (never free text in a condition by accident). */
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VERDICTS = ["pull_request_review_approved", "pull_request_review_rejected"];

/** The fields that name one issue revision: an edited title or description makes a new one. */
export const ISSUE_REVISION = [
  "repository.full_name",
  "issue.number",
  "issue.title",
  "issue.body",
];

export function isPrRevision(paths: readonly string[]): boolean {
  return samePaths(paths, PR_REVISION);
}

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && b.every((p, i) => a[i] === p);
}

/** What a "Run once per" reviews: a pull request or an issue, at a revision of it (any of its known
 *  revision fields beside the repository and the number), or neither. */
export function reviewedKind(paths: readonly string[]): "pr" | "issue" | null {
  const is = (item: string[], revision: string[]) =>
    item.every((p) => paths.includes(p)) &&
    paths.length > item.length &&
    paths.every((p) => item.includes(p) || revision.includes(p));
  if (is(PR_REVISION.slice(0, 2), PR_REVISION.slice(2))) return "pr";
  if (is(ISSUE_REVISION.slice(0, 2), [...ISSUE_REVISION.slice(2), "issue.updated_at"]))
    return "issue";
  return null;
}

/** The reviewer's own word on the same revision: a formal review of a pull request, a comment on an
 *  issue. `issue.updated_at` is left out: the comment itself changes it. */
export function verdictDoneWhen(account: string, oncePer: readonly string[]): DoneWhen {
  const sender: WebhookCondition = { path: "sender.login", op: "is", value: account };
  return {
    when:
      reviewedKind(oncePer) === "issue"
        ? [
            { path: "action", op: "is", value: "created" },
            { path: "comment", op: "exists" },
            { path: "issue.pull_request", op: "missing" },
            sender,
          ]
        : [{ path: "review.type", op: "one_of", value: VERDICTS }, sender],
    same: oncePer.filter((p) => p !== "issue.updated_at"),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function accountIn(when: WebhookCondition[], path: string): string {
  const c = when.find((x) => x.path === path && x.op === "is");
  return typeof c?.value === "string" ? c.value : "";
}

/** The reviewer account of a `done_when` this page writes, or "" for any other. */
export function reviewerOfDoneWhen(d: DoneWhen, oncePer: readonly string[]): string {
  const a = accountIn(d.when, "sender.login");
  return a && same(d, verdictDoneWhen(a, oncePer)) ? a : "";
}

function reviewTrigger(f: EditorForm, oncePer: string[]): Partial<HookTrigger> {
  if (f.actionKind !== "start_session" || !oncePer.length) return {};
  const on = reviewedKind(oncePer) !== null && !!f.reviewer;
  const done = f.reviewVerdict && on ? verdictDoneWhen(f.reviewer, oncePer) : f.doneWhenKept;
  return done ? { done_when: done } : {};
}

export function reviewProblems(f: EditorForm): string[] {
  if (!reviewedKind(f.oncePer) || !f.reviewVerdict) return [];
  if (!f.reviewer) return [t("automationForm.reviews.noAccount")];
  if (!ACCOUNT_RE.test(f.reviewer)) return [t("automationForm.reviews.badAccount")];
  return [];
}

/** "Run once per" as the server validates it (`webhook_events.validate_once_per`). */
export function oncePerProblems(paths: readonly string[]): string[] {
  const out: string[] = [];
  if (paths.length > ONCE_PER_MAX) out.push(t("automationForm.oncePer.max", { max: String(ONCE_PER_MAX) }));
  const seen = new Set<string>();
  paths.forEach((p, i) => {
    const n = String(i + 1);
    if (!validPath(p)) out.push(t("automationForm.oncePer.path", { n }));
    else if (p.includes("[]")) out.push(t("automationForm.oncePer.list", { n }));
    else if (seen.has(p)) out.push(t("automationForm.oncePer.chosen", { n, path: p }));
    seen.add(p);
  });
  return out;
}

/** What holds a list of conditions (the trigger's, and a playbook run's wake-only ones). */
function conditionProblems(list: ConditionDraft[], label: (n: string) => string): string[] {
  const out: string[] = [];
  list.forEach((c, i) => {
    const what = label(String(i + 1));
    if (!validPath(c.path)) {
      out.push(t("automationForm.cond.path", { what }));
      return;
    }
    const takes = OP_TAKES[c.op];
    if (!takes) return;
    const items = conditionValues(c);
    // Missing: no value, a fresh row never typed into, or an empty value where the server needs
    // text (`contains`) or a number / yes-no. An empty TEXT for is, is not or one of is a value.
    const missing = (v: ValueDraft) =>
      v.unset || (v.text === "" && (takes === "text" || v.type !== "text"));
    if (!items.length || items.some(missing)) {
      out.push(t("automationForm.cond.value", { what }));
      return;
    }
    if (takes === "list" && items.length > CHOICES_MAX)
      out.push(t("automationForm.cond.valuesMax", { what, max: String(CHOICES_MAX) }));
    if (items.some((v) => v.text.length > VALUE_MAX || /\n/.test(v.text)))
      out.push(t("automationForm.cond.valueLength", { what, max: String(VALUE_MAX) }));
    else {
      const bad = items.find((v) => takes !== "text" && typedValue(v.text, v.type) === undefined);
      if (bad)
        out.push(
          bad.type === "number"
            ? t("automationForm.cond.notNumber", { what, value: bad.text })
            : t("automationForm.cond.notYesNo", { what, value: bad.text }),
        );
    }
  });
  return out;
}

function eventsProblems(f: EditorForm): string[] {
  if (!fromListHook(f)) return [];
  const out: string[] = [];
  out.push(...oncePerProblems(f.oncePer));
  out.push(...reviewProblems(f));
  if (f.when.length > CONDITIONS_MAX)
    out.push(t("automationForm.cond.max", { max: String(CONDITIONS_MAX) }));
  out.push(...conditionProblems(f.when, (n) => t("automationForm.cond.label", { n })));
  return out;
}

/** "Run a playbook" (#2221 P3): what the form must hold before the server is asked. The server's
 *  own check at save is the authority for the procedure, the team and the release of unattended. */
/** An unattended playbook run needs an end the standing consent can carry (server:
 *  `mission_approval.CONSENT_DAYS_MAX`). Held on the Limits step, where the expiry is set. */
function limitsProblems(f: EditorForm): string[] {
  if (f.actionKind !== "run_playbook" || f.playStart !== "unattended") return [];
  const latest = Date.now() / 1000 + PLAY_UNATTENDED_DAYS * 86400;
  return f.expiresAt == null || f.expiresAt > latest
    ? [t("automationForm.play.unattendedExpiry", { days: String(PLAY_UNATTENDED_DAYS) })]
    : [];
}

function playProblems(f: EditorForm): string[] {
  const out: string[] = [];
  if (!f.projectId) out.push(t("automationForm.chooseProject"));
  else if (!f.playFlow) out.push(t("automationForm.play.chooseProcedure"));
  if (!fromListHook(f) || !f.playItem) return out;
  const repos = playRepos(f);
  if (!repos.length) out.push(t("automationForm.play.noRepo"));
  else if (repos.length > CHOICES_MAX) out.push(t("automationForm.play.reposMax", { max: String(CHOICES_MAX) }));
  const bad = repos.find((r) => !validRepoAddress(r));
  if (bad) out.push(t("automationForm.play.badRepo", { repo: bad }));
  if (!validPath(f.playRepoPath)) out.push(t("automationForm.play.repoPath"));
  if (!validPath(f.playNumberPath)) out.push(t("automationForm.play.numberPath"));
  if (f.playRevisionPath.trim() && !validPath(f.playRevisionPath))
    out.push(t("automationForm.play.revisionPath"));
  if (!Number.isInteger(f.playPerItem) || f.playPerItem < 1 || f.playPerItem > PLAY_PER_ITEM_MAX)
    out.push(t("automationForm.play.perItem", { max: String(PLAY_PER_ITEM_MAX) }));
  if (f.playWake.length > CONDITIONS_MAX) out.push(t("automationForm.play.wakeMax", { max: String(CONDITIONS_MAX) }));
  out.push(...conditionProblems(f.playWake, (n) => t("automationForm.cond.wakeLabel", { n })));
  return out;
}

function whatProblems(f: EditorForm): string[] {
  const out: string[] = [];
  const hook = f.triggerKind === "webhook";
  if (hook && f.actionKind === "start_mission")
    out.push(t("automationForm.what.webhookMission"));
  if (f.actionKind === "start_mission" && !f.projectId)
    out.push(t("automationForm.chooseProject"));
  if (f.actionKind === "start_session" && !f.engine)
    out.push(t("automationForm.what.chooseAgent"));
  if (f.actionKind === "start_session" && !f.folder)
    out.push(t("automationForm.what.chooseFolder"));
  if (f.actionKind === "send_to_session" && !f.sessionKey)
    out.push(t("automationForm.what.chooseSession"));
  if (f.actionKind === "send_message") {
    if (!f.connector) out.push(t("automationForm.what.chooseConnector"));
    else if (!f.recipient) out.push(t("automationForm.what.chooseRecipient"));
  }
  if (f.actionKind === "write_memory") {
    if (!f.projectId) out.push(t("automationForm.chooseProject"));
    if (!f.noteTitle.trim()) out.push(t("automationForm.what.noteTitle"));
  }
  if (f.actionKind === "close_session") {
    if (!f.when.length) out.push(t("automationForm.close.noEvents"));
    if (!f.closeFrom) out.push(t("automationForm.close.chooseFrom"));
    else if (!Object.keys(f.closeMatch).length) out.push(t("automationForm.close.noMatch"));
    for (const [name, m] of Object.entries(f.closeMatch))
      if (!validPath(m.path)) out.push(t("automationForm.fieldPath", { field: name }));
    return out; // it carries no message
  }
  if (f.actionKind === "run_command" || f.actionKind === "run_script") {
    out.push(...runLocalProblems(f));
    return out; // its argument list is its content: there is no message to write
  }
  if (f.actionKind === "run_playbook") {
    out.push(...playProblems(f));
    return out; // the procedure is its content: there is no message to write
  }
  if (f.actionKind === "publish_artifact") {
    if (!f.projectId) out.push(t("automationForm.chooseProject"));
    const p = f.artifactPath.trim();
    if (!p) out.push(t("automationForm.publish.noPath"));
    else if (p.startsWith("/") || p.startsWith("~"))
      out.push(t("automationForm.publish.relative"));
    else if (p.split("/").some((s) => s === ".."))
      out.push(t("automationForm.publish.inside"));
    const hook = fromListHook(f);
    if (!(hook && f.lineMaps.title) && !f.artifactTitle.trim()) out.push(t("automationForm.publish.noTitle"));
    for (const k of ["title", "why"] as const) {
      const m = hook ? f.lineMaps[k] : null;
      if (m && !validPath(m.path)) out.push(t("automationForm.fieldPath", { field: k }));
    }
    return out;
  }
  if (f.actionKind === "call_webhook") {
    const why = destinationProblem(f.destination);
    if (why) out.push(why);
    const names = f.bodyFields.map((b) => b.name);
    if (names.length > BODY_FIELDS_MAX) out.push(t("automationForm.body.max", { max: String(BODY_FIELDS_MAX) }));
    if (names.some((n) => !BODY_FIELD_RE.test(n)))
      out.push(t("automationForm.body.name"));
    if (new Set(names).size !== names.length) out.push(t("automationForm.body.same"));
    for (const b of f.bodyFields)
      if (b.map && fromListHook(f)) {
        if (!validPath(b.map.path))
          out.push(
            b.name ? t("automationForm.fieldPath", { field: b.name }) : t("automationForm.body.pathUnnamed"),
          );
      }
    return out; // its body is its fields: there is no message to write
  }
  if (fromListHook(f) && !apiTarget(f))
    out.push(t("automationForm.what.apiOnly"));
  if (f.messageMode === "text" && !f.text.trim())
    out.push(
      f.actionKind === "start_mission"
        ? t("automationForm.what.writeInstruction")
        : t("automationForm.what.writeMessage"),
    );
  if (f.messageMode === "template" && !f.templateId)
    out.push(t("automationForm.what.chooseTemplate"));
  if (f.messageMode === "template" && fromListHook(f)) out.push(...mappingProblems(f));
  return out;
}

function mappingProblems(f: EditorForm): string[] {
  const out: string[] = [];
  const entries = Object.entries(f.fromDelivery);
  if (entries.length > MAPPED_MAX)
    out.push(t("automationForm.map.max", { max: String(MAPPED_MAX) }));
  for (const [field, m] of entries) {
    if (!validPath(m.path)) {
      out.push(t("automationForm.fieldPath", { field }));
      continue;
    }
    if (m.path.includes("[]"))
      out.push(t("automationForm.map.list", { field }));
    if (m.type === "choice") {
      const ch = m.choices;
      if (!ch.length || ch.some((v) => v === ""))
        out.push(t("automationForm.map.choicesEmpty", { field }));
      else if (ch.length > CHOICES_MAX)
        out.push(t("automationForm.map.choicesMax", { field, max: String(CHOICES_MAX) }));
      else if (ch.some((v) => v.length > TEXT_MAX || !TEXT_RE.test(v)))
        out.push(t("automationForm.map.choicesText", { field }));
    }
  }
  return out;
}

/** Whether the session a webhook starts or messages is an API client. Only a target the roster
 *  KNOWS runs in a terminal fails: an unknown roster is left to the server's check at save. */
function apiTarget(f: EditorForm): boolean {
  if (f.actionKind === "start_session")
    return !f.engine || runsInTerminal(f.engine) !== true;
  if (f.actionKind === "send_to_session") {
    const engine = sessionEngine(f.sessionKey);
    return !engine || runsInTerminal(engine) !== true;
  }
  return true;
}

/** The engine of a session key (`<engine>:<native id>`), or "". */
export function sessionEngine(key: string): string {
  const i = key.indexOf(":");
  return i > 0 ? key.slice(0, i) : "";
}

// ---- the wizard (#2221 P2b) ------------------------------------------------------------------------

export type WizardStepId = "when" | "events" | "what" | "limits" | "review";

/** The five steps, in order. Each fits one phone screen; advanced options are folded away. */
export const WIZARD_STEPS: readonly { id: WizardStepId; label: string }[] = [
  { id: "when", get label() { return t("automationForm.steps.when"); } },
  { id: "events", get label() { return t("automationForm.steps.events"); } },
  { id: "what", get label() { return t("automationForm.steps.what"); } },
  { id: "limits", get label() { return t("automationForm.steps.limits"); } },
  { id: "review", get label() { return t("automationForm.steps.review"); } },
];

/** A schedule, a once and Run now have no events to choose: step 2 is skipped. */
export function eventsSkipped(f: EditorForm): boolean {
  return f.triggerKind !== "webhook";
}

/** The server's bounds (`webhook_events`). */
export const CONDITIONS_MAX = 8;
export const CHOICES_MAX = 20;
export const MAPPED_MAX = 16;
const VALUE_MAX = 200;
const TEXT_MAX = 200;
const PATH_MAX = 160;
const PATH_RE =
  /^[A-Za-z0-9_-]{1,64}(\[\])?(\.[A-Za-z0-9_-]{1,64}(\[\])?){0,5}$/;
const TEXT_RE = /^[A-Za-z0-9 _.,:;/#@()+-]*$/;

/** Whether `path` is a field path the server accepts (`webhook_events.PATH_RE`). */
export function validPath(path: string): boolean {
  return path.length <= PATH_MAX && PATH_RE.test(path);
}

/** Which operators take a value, and what kind (`webhook_events.OPS`). */
export const OP_TAKES: Record<ConditionOp, "one" | "list" | "text" | null> = {
  is: "one",
  is_not: "one",
  one_of: "list",
  contains: "text",
  is_true: null,
  is_false: null,
  exists: null,
  missing: null,
};

export const OP_WORDS: Record<ConditionOp, string> = {
  get is() {
    return t("automationText.op.is");
  },
  get is_not() {
    return t("automationText.op.isNot");
  },
  get one_of() {
    return t("automationText.op.oneOf");
  },
  get contains() {
    return t("automationText.op.contains");
  },
  get is_true() {
    return t("automationText.op.isTrue");
  },
  get is_false() {
    return t("automationText.op.isFalse");
  },
  get exists() {
    return t("automationText.op.exists");
  },
  get missing() {
    return t("automationText.op.missing");
  },
};

export const MAPPED_TYPE_WORDS: Record<MappedType, string> = {
  get number() {
    return t("automationText.type.number");
  },
  get choice() {
    return t("automationText.type.choice");
  },
  get text() {
    return t("automationText.type.text");
  },
  get yes_no() {
    return t("automationText.type.yesNo");
  },
};

/** The values an operator reads: every element for `one_of`, the first for the others. */
export function conditionValues(c: ConditionDraft): ValueDraft[] {
  const takes = OP_TAKES[c.op];
  if (!takes) return [];
  return takes === "list" ? c.values : c.values.slice(0, 1);
}

/** How a delivery field's type (`webhooks._type_of`) reads a condition's value. */
export function valueTypeOf(shapeType: string | undefined): ConditionValueType {
  if (shapeType === "number") return "number";
  if (shapeType === "yes/no") return "yes_no";
  return "text";
}

/** One value text as its type, or `undefined` when it isn't one. */
function typedValue(text: string, t: ConditionValueType): ConditionScalar | undefined {
  const v = text.trim();
  if (t === "number") {
    if (v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  if (t === "yes_no") {
    const w = v.toLowerCase();
    if (w === "yes" || w === "true") return true;
    if (w === "no" || w === "false") return false;
    return undefined;
  }
  return text;
}

function scalarText(v: ConditionScalar): string {
  if (typeof v === "boolean") return v ? "yes" : "no";
  return String(v);
}

/** A stored value as the wizard edits it: its text, and its own type. */
export function valueDraft(v: ConditionScalar): ValueDraft {
  return {
    text: scalarText(v),
    type: typeof v === "number" ? "number" : typeof v === "boolean" ? "yes_no" : "text",
  };
}

/** A stored condition as the wizard edits it: each value its own element, with its own type. */
export function conditionDraft(c: WebhookCondition): ConditionDraft {
  const vals = Array.isArray(c.value) ? c.value : c.value === undefined ? [] : [c.value];
  return { path: c.path, op: c.op, values: vals.map(valueDraft) };
}

/** One value as the server stores it: typed by its own type. One that doesn't read as its type is
 *  sent as typed (the step holds it as a problem first). */
function valueBody(v: ValueDraft): ConditionScalar {
  return typedValue(v.text, v.type) ?? v.text;
}

/** The condition the server stores: each value typed, and only for an operator that takes one. */
export function conditionBody(d: ConditionDraft): WebhookCondition {
  const takes = OP_TAKES[d.op];
  const path = d.path.trim();
  if (!takes) return { path, op: d.op };
  if (takes === "list") return { path, op: d.op, value: d.values.map(valueBody) };
  const first = d.values[0] ?? { text: "", type: "text" as const };
  // `contains` reads a text, whatever the field.
  if (takes === "text") return { path, op: d.op, value: first.text };
  return { path, op: d.op, value: valueBody(first) };
}

/** The mapping the server stores: choices only for a choice, and only non-empty. */
export function mappingBody(
  m: Record<string, MappingDraft>,
): Record<string, DeliveryMapping> {
  const out: Record<string, DeliveryMapping> = {};
  for (const [field, d] of Object.entries(m)) {
    out[field] =
      d.type === "choice"
        ? { path: d.path.trim(), type: d.type, choices: [...d.choices] }
        : { path: d.path.trim(), type: d.type };
  }
  return out;
}

/** The preset the form's conditions ARE (`""` for none, so every signed delivery), or `null` when
 *  they are the operator's own. */
export function chosenPreset(
  f: EditorForm,
  presets: readonly WebhookPreset[],
): string | null {
  if (!f.when.length) return "";
  const mine = JSON.stringify(f.when.map(conditionBody));
  return presets.find((p) => JSON.stringify(p.when) === mine)?.id ?? null;
}

/** Choosing a preset COPIES its conditions into the automation: a later catalogue change can't
 *  widen it. `null` = every signed delivery. */
export function withPreset(f: EditorForm, preset: WebhookPreset | null): EditorForm {
  return { ...f, when: preset ? preset.when.map(conditionDraft) : [] };
}

/** The template fields a delivery may fill: the template's own typed fields — never a library
 *  field, never a secret. */
export function mappableFields(t: Template | null): string[] {
  return (t?.fields ?? [])
    .filter((x) => x.source !== "library" && x.kind !== "secret")
    .map((x) => x.name);
}

/** A field's value source: a fixed value, or from the delivery (an empty mapping to fill in). */
export function withFieldSource(
  f: EditorForm,
  field: string,
  source: "fixed" | "delivery",
): EditorForm {
  const values = { ...f.values };
  const fromDelivery = { ...f.fromDelivery };
  if (source === "delivery") {
    delete values[field];
    fromDelivery[field] ??= { path: "", type: "text", choices: [] };
  } else delete fromDelivery[field];
  return { ...f, values, fromDelivery };
}

/** What a field of the last delivery is, in words ("a number", "text"). */
function shapeWord(type: string): string {
  if (type === "number") return t("automationForm.shape.number");
  if (type === "yes/no") return t("automationForm.shape.yesNo");
  if (type === "list") return t("automationForm.shape.list");
  if (type === "object") return t("automationForm.shape.object");
  if (type === "empty") return t("automationForm.shape.empty");
  return t("automationForm.shape.text");
}

const MAPPED_FITS: Record<MappedType, string[]> = {
  number: ["number"],
  yes_no: ["yes/no"],
  text: ["text"],
  choice: ["text"],
};

/** What the last delivery's SHAPE says about the conditions and the mapping: a field it did not
 *  have is a warning (it may never match; a run missing it is refused), a type that can't fit is a
 *  problem that holds the step. No shape (no delivery yet) checks nothing. */
export function deliveryChecks(
  f: EditorForm,
  shape: readonly ShapeField[] | null,
): Record<"events" | "what", { problems: string[]; warnings: string[] }> {
  const out = {
    events: { problems: [] as string[], warnings: [] as string[] },
    what: { problems: [] as string[], warnings: [] as string[] },
  };
  if (!fromListHook(f) || !shape || !shape.length) return out;
  const types = new Map(shape.map((x) => [x.path, String(x.type)]));
  f.when.forEach((c, i) => {
      if (!validPath(c.path)) return;
      const type = types.get(c.path);
      if (type === undefined) {
        if (c.op !== "missing")
          out.events.warnings.push(t("automationForm.check.notInDelivery", { path: c.path }));
        return;
      }
      const what = t("automationForm.cond.label", { n: String(i + 1) });
      if ((c.op === "is_true" || c.op === "is_false") && type !== "yes/no" && type !== "empty")
        out.events.problems.push(
          t("automationForm.check.notYesNo", { what, path: c.path, shape: shapeWord(type) }),
        );
      if (c.op === "contains" && type !== "text" && type !== "empty")
        out.events.problems.push(t("automationForm.check.notText", { what, path: c.path, shape: shapeWord(type) }));
    });
  if (f.messageMode === "template")
    for (const [field, m] of Object.entries(f.fromDelivery)) {
      if (!validPath(m.path) || m.path.includes("[]")) continue;
      const type = types.get(m.path);
      if (type === undefined) {
        out.what.warnings.push(t("automationForm.check.mapMissing", { field, path: m.path }));
        continue;
      }
      if (type === "empty") {
        out.what.warnings.push(t("automationForm.check.mapEmpty", { field, path: m.path }));
        continue;
      }
      if (!MAPPED_FITS[m.type].includes(type))
        out.what.problems.push(
          t("automationForm.check.mapType", {
            field,
            path: m.path,
            shape: shapeWord(type),
            type: m.type === "number" ? "number" : m.type === "yes_no" ? "yesNo" : m.type === "choice" ? "choice" : "text",
          }),
        );
    }
  return out;
}

/** What an unusual schedule or limit costs, said beside the field and again in the review. Never
 *  holds a step: the operator decides (#2994). */
export function limitWarnings(
  f: EditorForm,
  at: AutomationWarnAt | undefined,
): Record<"when" | "limits", string[]> {
  const out = { when: [] as string[], limits: [] as string[] };
  if (!at) return out; // a server from before the warnings
  const every =
    f.triggerKind === "schedule" && f.cadenceKind === "interval" && f.every > 0
      ? f.every * (f.unit === "hours" ? 60 : 1)
      : null;
  if (every !== null && every < at.interval_minutes)
    out.when.push(t("automationForm.warn.interval", { count: every, n: String(every) }));
  const slots = every === null ? 0 : Math.floor(1440 / every);
  if (slots > f.maxRunsPerDay)
    out.limits.push(t("automationForm.warn.capped", { slots: String(slots), perDay: String(f.maxRunsPerDay) }));
  if (f.maxRunsPerDay > at.runs_per_day)
    out.limits.push(t("automationForm.warn.perDay", { n: String(f.maxRunsPerDay) }));
  if (f.concurrency === "allow" && f.maxConcurrent > at.concurrent)
    out.limits.push(t("automationForm.warn.concurrent", { n: String(f.maxConcurrent) }));
  if (f.pauseAfterFailures > at.failures)
    out.limits.push(t("automationForm.warn.failures", { n: String(f.pauseAfterFailures) }));
  return out;
}

/** The limits in one line, for step 4 and the review. */
export function limitsWords(f: EditorForm): string {
  const conc =
    f.concurrency === "skip"
      ? t("automationForm.limits.oneAtATime")
      : t("automationForm.limits.upTo", { n: String(f.maxConcurrent) });
  const ends =
    f.expiresAt == null
      ? t("automationForm.limits.untilOff")
      : t("automationForm.limits.stopsOn", {
          date: formatDate(f.expiresAt * 1000, { day: "2-digit", month: "short", year: "numeric" }, siteLocale("GB")),
        });
  return t("automationForm.limits.line", {
    conc,
    perDay: String(f.maxRunsPerDay),
    failures: String(f.pauseAfterFailures),
    ends,
  });
}

/** Which events it acts on, in words, for the review. */
export function eventsWords(
  f: EditorForm,
  presets: readonly WebhookPreset[],
): string {
  if (f.triggerKind !== "webhook") return "";
  const p = chosenPreset(f, presets);
  if (p === "") return t("automationForm.events.every");
  if (p) return presets.find((x) => x.id === p)?.label ?? p;
  return f.when
    .map((c) =>
      OP_TAKES[c.op]
        ? t("automationForm.events.conditionValues", {
            path: c.path,
            op: OP_WORDS[c.op],
            values: conditionValues(c).map((v) => v.text).join(", "),
          })
        : t("automationForm.events.condition", { path: c.path, op: OP_WORDS[c.op] }),
    )
    .join(" · ");
}

// ---- consent -------------------------------------------------------------------------------------

/** The consent a refused request asks for, or `null` when the refusal is something else.
 *
 *  Two shapes carry it: a widening save / a first enable (422, `scope_digest` in the body) and a
 *  scope that changed between reading it and consenting (409, the fresh scope in the body). Either
 *  way the dialog shows the server's lines and resends with the server's digest — never one the
 *  client computed. */
export function consentFromError(e: unknown): ConsentRequired | null {
  if (!(e instanceof ApiError) || (e.status !== 422 && e.status !== 409))
    return null;
  const r = e.record as ConsentRequired | undefined;
  if (!r || typeof r.scope_digest !== "string" || !Array.isArray(r.scope_lines))
    return null;
  return {
    detail: typeof r.detail === "string" ? r.detail : e.message,
    // PRESENCE IS KEPT: `undefined` = the server did not say; `[]` = it said nothing widened.
    widened: Array.isArray(r.widened) ? r.widened : undefined,
    scope: r.scope,
    scope_lines: r.scope_lines,
    scope_digest: r.scope_digest,
  };
}

/** The consent an enable needs, from the automation as read: its current scope and digest. */
export function consentForEnable(a: Automation): ConsentRequired | null {
  if (!a.scope_digest) return null;
  return {
    detail: "enabling needs your consent to its full scope",
    widened: [],
    scope: a.scope ?? undefined,
    scope_lines: a.scope_lines,
    scope_digest: a.scope_digest,
  };
}

/** The server's widened items are phrases ("higher mission autonomy"); a scope line is highlighted
 *  when it is about one of them. Matched on a keyword per item, so a wording change on either side
 *  degrades to "the list above names what widened", never to a wrong highlight of an unrelated
 *  line. */
const WIDENED_KEYS: [RegExp, RegExp][] = [
  [/autonomy/i, /^Autonomy/i],
  [/bypass/i, /bypass/i],
  [/target|action/i, /^(Starts|Types into)/i],
  [/agent|model/i, /^(Starts a|The agent)/i],
  [/trigger|schedule|more often/i, /^(On a schedule|Once|Only when)/i],
  [/daily cap/i, /\/day/i],
  [/failures/i, /^Pauses after/i],
  [/checklist/i, /^Checklist/i],
];

export function widenedLine(line: string, widened: string[]): boolean {
  return widened.some((w) =>
    WIDENED_KEYS.some(([item, l]) => item.test(w) && l.test(line)),
  );
}

/** A copy's body: the same configuration under a new name. Always created OFF by the server. */
export function duplicateBody(a: Automation): AutomationConfig | null {
  if (!a.trigger || !a.action || !a.policy) return null;
  const trigger =
    // A once in the past cannot be saved; the copy becomes manual until the operator picks a time.
    a.trigger.kind === "once" && a.next_run == null
      ? ({ kind: "manual" } as Trigger)
      : a.trigger;
  return {
    name: `${a.name} (copy)`.slice(0, 80),
    trigger,
    action: a.action,
    // A copy is not a gallery setup: the run limit that came with one does not go along (#2653).
    policy: Object.fromEntries(
      Object.entries(a.policy).filter(([k]) => k !== "max_run_minutes"),
    ) as Automation["policy"] & object,
  };
}

/** What a dialog says when the scope moved while it was open (a 409 with a fresh scope). */
export const SCOPE_MOVED_NOTE: Said = keep("automationText.consent.scopeMoved");

/** The consent to re-open after a 409 carrying a fresh scope. The server's `widened` wins whenever
 *  it is PRESENT — an explicit `[]` means nothing widens now, and must not be overridden by labels
 *  from the old dialog. Only when the field is absent (an older server) is the previous list
 *  carried forward, so what widened is never silently dropped. */
export function reconsent(
  next: ConsentRequired,
  prev: ConsentRequired | null,
): ConsentRequired {
  if (next.widened !== undefined) return next;
  return { ...next, widened: prev?.widened ?? [] };
}

// ---- API first: terminal targets and "Switch to API client" (#1728 Phase 2) -------------------------

/** Does this automation start a session in a TERMINAL (a console client)? Asked of the roster's
 *  runtime — any console target, whatever its history: nothing is stamped on the row. Such an
 *  automation keeps running (no cutoff before #1728 Phase 3) and is labelled "Terminal —
 *  unreliable unattended": a terminal has nobody watching it. `false` while the roster is unknown. */
export function isTerminalTarget(
  action: AutomationAction | null | undefined,
): boolean {
  return (
    action?.kind === "start_session" && runsInTerminal(action.engine) === true
  );
}

/** The API client a terminal automation can switch to: its family's API client (the server's
 *  `families` block), preferring one the server admits for unattended use (`engines[].ok`, the
 *  same check that refuses the save). `null` when the family has no API client — then there is
 *  nothing to switch to and no button. `ok: false` carries the server's reason: the button is
 *  shown, disabled, saying why — never a terminal fallback. */
export function apiSwitchFor(
  action: AutomationAction | null | undefined,
  admitted: readonly UnattendedEngine[],
): { engine: string; ok: boolean; reason: string } | null {
  if (!action || action.kind !== "start_session" || !isTerminalTarget(action))
    return null;
  const family = familyOf(action.engine);
  if (!family) return null;
  const apiClients = family.clients.filter((c) => {
    const info = engineInfo(c);
    return !!info && info.runtime === "api" && isActive(info);
  });
  if (apiClients.length === 0) return null;
  const ok = apiClients.find((c) => admitted.some((e) => e.id === c && e.ok));
  if (ok) return { engine: ok, ok: true, reason: "" };
  const first = apiClients[0];
  const why =
    admitted.find((e) => e.id === first)?.reason ||
    family.reasons[first] ||
    t("automationText.agent.notYet");
  return { engine: first, ok: false, reason: why };
}

/** The body "Switch to API client" saves through the ordinary validated `PATCH`: the same action
 *  on the API client, on its default model, asking before each request. The terminal's permission
 *  grant is NEVER carried over — a switch is a fresh consent (the server re-asks for an enabled
 *  automation, and validates the client's own model and permission settings). */
export function switchBody(
  a: Automation,
  engine: string,
): { revision: number; action: AutomationAction } | null {
  if (!a.action || a.action.kind !== "start_session") return null;
  return {
    revision: a.revision,
    action: { ...a.action, engine, model: null, bypass: false },
  };
}

// ---- the What step's pickers: API first (#2244) ----------------------------------------------------

/** Is `id` an API agent (runtime `api`, not retiring), asked of the loaded roster? Not a terminal
 *  agent, not the plain shell, not the chat "API agent" (runtime `chat`, which runs no agent). An
 *  id the roster doesn't know — or a roster not loaded yet — is not one: nothing is guessed. */
export function isApiAgent(id: string): boolean {
  const info = engineInfo(id);
  return !!info && info.runtime === "api" && isActive(info);
}

/** The server's refusal for an API client that can start but is not admitted for unattended work
 *  (`automation_runner.NOT_ADMITTED`). Matched only to choose the plain words below: if the server
 *  rewords it, the line falls back to `NOT_AVAILABLE_WORDS`, which is still true. */
const NOT_ADMITTED_REASON = "this agent's API client can't run unattended yet";
/** The English of `automationText.agent.held` / `.notAvailable`, as {@link agentPicker} says it
 *  in English. The picker reads the catalog, in the language active when it is shown. */
export const HELD_WORDS = "not cleared for unattended work yet";
export const NOT_AVAILABLE_WORDS = "not available for unattended work";

export interface AgentPicker {
  /** The API agents the server admits for unattended work, in the server's order. */
  offered: string[];
  /** Targets the picker must keep showing although they aren't offered: what the stored
   *  automation (or the form) already uses — a terminal agent, or an API agent no longer admitted. */
  kept: string[];
  /** One plain line per API agent that is installed (the roster says it can start) but that the
   *  server doesn't admit. Nothing for terminal agents, agents that aren't installed, the shell or
   *  the chat agent: none of them is a choice here, so none needs explaining. */
  why: { id: string; line: string }[];
}

/** The Agent picker of "Start a session" (#2244): API agents only, from the server's verdicts
 *  (`GET /api/automations` → `engines`) and the roster's runtime. Never the raw diagnostics. */
export function agentPicker(
  engines: readonly UnattendedEngine[],
  keep: readonly string[],
  label: (id: string) => string,
): AgentPicker {
  const offered = engines.filter((e) => e.ok && isApiAgent(e.id)).map((e) => e.id);
  const kept: string[] = [];
  for (const id of keep) if (id && !offered.includes(id) && !kept.includes(id)) kept.push(id);
  const why = engines
    .filter((e) => !e.ok && isApiAgent(e.id) && engineInfo(e.id)?.present === true)
    .map((e) => ({
      id: e.id,
      line: t("automationText.agent.line", {
        agent: label(e.id),
        why: e.reason === NOT_ADMITTED_REASON ? t("automationText.agent.held") : t("automationText.agent.notAvailable"),
      }),
    }));
  return { offered, kept, why };
}

/** The Session picker of "Message a session" (#2244): API sessions, plus the sessions in `keep`
 *  (what the stored automation or the form already targets), whatever they run in. */
export function sessionPicker(sessions: readonly Session[], keep: readonly string[]): Session[] {
  return sessions.filter((s) => isApiAgent(s.engine) || keep.includes(s.id));
}

// ---- a specialist an automation may start ---------------------------------------------------------

export interface ReviewerOption {
  id: string;
  /** The agent its current version runs on: "Run as a specialist" lists those on the chosen one. */
  engine: string;
  /** The version a choice pins: the specialist's CURRENT one. */
  version: number;
  label: string;
  /** Why it can't be chosen right now, or "". */
  blocked: string;
}

/** The specialists an automation may start: only those on an API client (the roster's runtime —
 *  nothing unattended drives a terminal), never an archived one. One the server reports it can't
 *  start unattended (`engines[].ok`) is offered disabled with its reason; the server checks again
 *  at save and at every launch. `engineLabel` is passed in so this stays a pure function. */
export function reviewerOptions(
  specialists: readonly Specialist[] | null,
  admitted: readonly UnattendedEngine[],
  engineLabel: (id: string) => string,
): ReviewerOption[] {
  return (specialists ?? [])
    .filter(
      (s) => !s.archived && engineInfo(s.current.engine)?.runtime === "api",
    )
    .filter((s) => {
      const info = engineInfo(s.current.engine);
      return !!info && isActive(info);
    })
    .map((s) => {
      const v = s.current;
      const verdict = admitted.find((e) => e.id === v.engine);
      const named = { title: v.title || s.id, version: String(v.version), agent: engineLabel(v.engine) };
      return {
        id: s.id,
        engine: v.engine,
        version: v.version,
        label: v.model
          ? t("automationText.specialist.labelModel", { ...named, model: v.model })
          : t("automationText.specialist.label", named),
        blocked:
          verdict && !verdict.ok
            ? verdict.reason || t("automationText.specialist.blocked")
            : "",
      };
    });
}

/** "Run as a specialist" (#2222): the options on the session's agent. Each pins the specialist's
 *  CURRENT version; a stored pin to an older one is shown by the step, not offered here. */
export function specialistChoices(
  options: readonly ReviewerOption[],
  engine: string,
): ReviewerOption[] {
  return options.filter((o) => o.engine === engine);
}

/** Choosing the session's agent keeps a chosen specialist only when it runs on that agent. */
export function withEngine(
  f: EditorForm,
  engine: string,
  options: readonly ReviewerOption[],
): EditorForm {
  const keep = options.some((o) => o.id === f.specialistId && o.engine === engine);
  return keep ? { ...f, engine } : { ...f, engine, specialistId: "", specialistVersion: null };
}
