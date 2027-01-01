/** Settings → AI → HQ → On its own (#2726, epic #2494 P13): HQ starts a turn itself only from a
 *  standing instruction the Commander wrote, or for a follow-up it left itself (#2792). This
 *  section holds the switch (off by default;
 *  turning it on is the consent), the optional daily digest, the optional stricter row for turns
 *  HQ starts itself (R2: off by default, so they follow the Authority block above; when on,
 *  external, widens and runs commands are always a card) and the instructions. The server owns
 *  every value and the revisions each write is compared against (409 when stale; Reload rebinds
 *  an open editor to the current instruction); HQ itself can never write any of it (the routes
 *  refuse HQ's in-process calls). */
import { useCallback, useEffect, useRef, useState } from "react";
import { Stamp } from "../components/hud/Meters";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { ProjectEntity } from "../types/api";
import type {
  HqAuthorityValue,
  HqInitiative,
  HqInitiativeClass,
  HqInitiativePatch,
  HqInstruction,
  HqInstructionDraft,
  HqScheduleEvery,
  HqTrigger,
  HqTriggerKind,
} from "../types/hq";
import { HqFollowupsList } from "./HqFollowupsList";
import { HqSetupsList } from "./HqSetupsList";
import styles from "./Settings.module.css";

type T = ReturnType<typeof useT>;

// Labels are getters: read in the language active when shown, never frozen at import.
const ROWS: { readonly id: HqInitiativeClass; readonly label: string; readonly examples: string; readonly risky?: boolean }[] = [
  {
    id: "reversible",
    get label() { return tr("hqSettings.initiative.row.reversible"); },
    get examples() { return tr("hqSettings.initiative.row.reversibleExamples"); },
  },
  {
    id: "starts",
    get label() { return tr("hqSettings.initiative.row.starts"); },
    get examples() { return tr("hqSettings.initiative.row.startsExamples"); },
  },
  {
    id: "destructive",
    get label() { return tr("hqSettings.initiative.row.destructive"); },
    get examples() { return tr("hqSettings.initiative.row.destructiveExamples"); },
    risky: true,
  },
];

const KINDS: { readonly id: HqTriggerKind; readonly label: string }[] = [
  { id: "schedule", get label() { return tr("hqSettings.initiative.kind.schedule"); } },
  { id: "session_finished", get label() { return tr("hqSettings.initiative.kind.sessionFinished"); } },
  { id: "session_needs_you", get label() { return tr("hqSettings.initiative.kind.sessionNeedsYou"); } },
  { id: "notification", get label() { return tr("hqSettings.initiative.kind.notification"); } },
  { id: "mail", get label() { return tr("hqSettings.initiative.kind.mail"); } },
];

const EVERY: { readonly id: HqScheduleEvery; readonly label: string }[] = [
  { id: "day", get label() { return tr("hqSettings.initiative.every.day"); } },
  { id: "weekday", get label() { return tr("hqSettings.initiative.every.weekday"); } },
  { id: "week", get label() { return tr("hqSettings.initiative.every.week"); } },
  { id: "month", get label() { return tr("hqSettings.initiative.every.month"); } },
  { id: "hours", get label() { return tr("hqSettings.initiative.every.hours"); } },
];

/** The days of the week, Monday first (a trigger's `day` is 1 to 7). */
const WEEKDAYS = (t: T) => [
  t("hqSettings.initiative.weekday.mon"),
  t("hqSettings.initiative.weekday.tue"),
  t("hqSettings.initiative.weekday.wed"),
  t("hqSettings.initiative.weekday.thu"),
  t("hqSettings.initiative.weekday.fri"),
  t("hqSettings.initiative.weekday.sat"),
  t("hqSettings.initiative.weekday.sun"),
];

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

function isInitiative(v: unknown): v is HqInitiative {
  if (!v || typeof v !== "object") return false;
  const a = v as HqInitiative;
  return (
    typeof a.state === "string" &&
    !!a.classes &&
    typeof a.revision === "number" &&
    Array.isArray(a.instructions) &&
    !!a.limits
  );
}

/** A folder of a mailbox HQ reads (#2869), as a trigger names it and as people read it. */
interface MailSpot {
  connector: string;
  folder: string;
  label: string;
  account: string;
}
const spotId = (x: { connector?: string; folder?: string }) => `${x.connector} ${x.folder}`;

/** One trigger in words, for the list. */
function triggerWords(t: T, x: HqTrigger, spots: MailSpot[]): string {
  if (x.kind === "mail")
    return t("hqSettings.initiative.trigger.mail", {
      folder: spots.find((s) => spotId(s) === spotId(x))?.label ?? String(x.folder),
    });
  if (x.kind === "session_finished") return t("hqSettings.initiative.trigger.sessionFinished");
  if (x.kind === "session_needs_you") return t("hqSettings.initiative.trigger.sessionNeedsYou");
  if (x.kind === "notification") return t("hqSettings.initiative.trigger.notification");
  if (x.every === "hours") return t("hqSettings.initiative.trigger.hours", { hours: x.hours ?? 1 });
  if (x.every === "week")
    return t("hqSettings.initiative.trigger.week", { day: String(WEEKDAYS(t)[(x.day ?? 1) - 1]), at: String(x.at) });
  if (x.every === "month") return t("hqSettings.initiative.trigger.month", { day: x.day ?? 1, at: String(x.at) });
  if (x.every === "weekday") return t("hqSettings.initiative.trigger.weekday", { at: String(x.at) });
  return t("hqSettings.initiative.trigger.day", { at: String(x.at) });
}

const EMPTY: HqInstructionDraft = {
  title: "",
  text: "",
  triggers: [{ kind: "schedule", every: "day", at: "09:00" }],
  projects: [],
  paused: false,
};

const mailAt = (s: MailSpot): HqTrigger => ({ kind: "mail", connector: s.connector, folder: s.folder });

/** A schedule trigger carrying only the fields its `every` uses, as the server requires. */
function schedule(t: HqTrigger): HqTrigger {
  const every = t.every ?? "day";
  if (every === "hours") return { kind: "schedule", every, hours: t.hours ?? 6 };
  const out: HqTrigger = { kind: "schedule", every, at: t.at ?? "09:00" };
  if (every === "week" || every === "month") out.day = t.day ?? 1;
  return out;
}

function Editor({
  initial,
  projects,
  spots,
  limits,
  busy,
  onSave,
  onCancel,
}: {
  initial: HqInstructionDraft;
  projects: ProjectEntity[];
  spots: MailSpot[];
  limits: HqInitiative["limits"];
  busy: boolean;
  onSave: (draft: HqInstructionDraft) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<HqInstructionDraft>(initial);
  const sched = draft.triggers.find((t) => t.kind === "schedule");
  const has = (k: HqTriggerKind) => draft.triggers.some((t) => t.kind === k);
  const toggleKind = (k: HqTriggerKind) =>
    setDraft((d) => ({
      ...d,
      triggers: d.triggers.some((t) => t.kind === k)
        ? d.triggers.filter((t) => t.kind !== k)
        : [...d.triggers, k === "schedule" ? schedule({ kind: k }) : k === "mail" ? mailAt(spots[0]) : { kind: k }],
    }));
  const mail = draft.triggers.find((t) => t.kind === "mail");
  // A folder no longer ticked stays pickable while the instruction names it.
  const pickable =
    mail && !spots.some((s) => spotId(s) === spotId(mail))
      ? [...spots, { connector: mail.connector!, folder: mail.folder!, label: mail.folder!, account: "" }]
      : spots;
  const setMail = (id: string) =>
    setDraft((d) => ({
      ...d,
      triggers: d.triggers.map((x) => (x === mail ? mailAt(pickable.find((s) => spotId(s) === id)!) : x)),
    }));
  const setSchedule = (patch: Partial<HqTrigger>) =>
    setDraft((d) => ({
      ...d,
      triggers: d.triggers.map((t) => (t.kind === "schedule" ? schedule({ ...t, ...patch }) : t)),
    }));
  const toggleProject = (id: string) =>
    setDraft((d) => ({
      ...d,
      projects: d.projects.includes(id)
        ? d.projects.filter((p) => p !== id)
        : [...d.projects, id],
    }));
  const ready =
    draft.title.trim() !== "" &&
    draft.text.trim() !== "" &&
    draft.triggers.length > 0 &&
    draft.projects.length > 0 &&
    draft.projects.length <= limits.projects;
  return (
    <form
      className={styles.initiativeEditor}
      data-testid="hq-instruction-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) onSave({ ...draft, title: draft.title.trim(), text: draft.text.trim() });
      }}
    >
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.name")}</span>
        <input
          className={styles.aiInput}
          value={draft.title}
          maxLength={limits.title}
          onChange={(e) => setDraft({ ...draft, title: e.currentTarget.value })}
          data-testid="hq-instruction-title"
        />
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.text")}</span>
        <textarea
          className={`${styles.aiInput} ${styles.initiativeText}`}
          value={draft.text}
          maxLength={limits.text}
          rows={4}
          onChange={(e) => setDraft({ ...draft, text: e.currentTarget.value })}
          data-testid="hq-instruction-text"
        />
        <span className={styles.fieldNote}>
          {t("hqSettings.initiative.editor.textNote")}
        </span>
      </label>
      <fieldset className={styles.initiativeSet}>
        <legend className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.when")}</legend>
        <div className={styles.initiativeChips}>
          {KINDS.filter((k) => k.id !== "mail" || pickable.length > 0).map((k) => (
            <label key={k.id} className={styles.initiativeChip} data-on={has(k.id) || undefined}>
              <input
                type="checkbox"
                checked={has(k.id)}
                onChange={() => toggleKind(k.id)}
                data-testid={`hq-instruction-kind-${k.id}`}
              />
              {k.label}
            </label>
          ))}
        </div>
        {mail && (
          <label className={styles.aiField}>
            <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.folder")}</span>
            <select
              className={styles.aiInput}
              value={spotId(mail)}
              onChange={(e) => setMail(e.currentTarget.value)}
              data-testid="hq-instruction-folder"
            >
              {pickable.map((s) => (
                <option key={spotId(s)} value={spotId(s)}>
                  {s.account ? `${s.label} · ${s.account}` : s.label}
                </option>
              ))}
            </select>
            <span className={styles.fieldNote}>{t("hqSettings.initiative.editor.mailNote")}</span>
          </label>
        )}
        {sched && (
          <div className={styles.initiativeSchedule}>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.schedule")}</span>
              <select
                className={styles.aiInput}
                value={sched.every ?? "day"}
                onChange={(e) => setSchedule({ every: e.currentTarget.value as HqScheduleEvery })}
                data-testid="hq-instruction-every"
              >
                {EVERY.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
            {sched.every === "hours" ? (
              <label className={styles.aiField}>
                <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.hours")}</span>
                <input
                  type="number"
                  min={1}
                  max={24}
                  className={styles.aiInput}
                  value={sched.hours ?? 6}
                  onChange={(e) => setSchedule({ hours: Number(e.currentTarget.value) || 1 })}
                />
              </label>
            ) : (
              <>
                {sched.every === "week" && (
                  <label className={styles.aiField}>
                    <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.day")}</span>
                    <select
                      className={styles.aiInput}
                      value={sched.day ?? 1}
                      onChange={(e) => setSchedule({ day: Number(e.currentTarget.value) })}
                    >
                      {WEEKDAYS(t).map((d, i) => (
                        <option key={i} value={i + 1}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {sched.every === "month" && (
                  <label className={styles.aiField}>
                    <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.monthDay")}</span>
                    <input
                      type="number"
                      min={1}
                      max={28}
                      className={styles.aiInput}
                      value={sched.day ?? 1}
                      onChange={(e) => setSchedule({ day: Number(e.currentTarget.value) || 1 })}
                    />
                  </label>
                )}
                <label className={styles.aiField}>
                  <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.at")}</span>
                  <input
                    type="time"
                    className={styles.aiInput}
                    value={sched.at ?? "09:00"}
                    onChange={(e) => setSchedule({ at: e.currentTarget.value || "09:00" })}
                    data-testid="hq-instruction-at"
                  />
                </label>
              </>
            )}
          </div>
        )}
      </fieldset>
      <fieldset className={styles.initiativeSet}>
        <legend className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.projects")}</legend>
        {projects.length === 0 ? (
          <p className={styles.hint}>{t("hqSettings.initiative.editor.noProjects")}</p>
        ) : (
          <div className={styles.initiativeChips}>
            {projects.map((p) => (
              <label
                key={p.id}
                className={styles.initiativeChip}
                data-on={draft.projects.includes(p.id) || undefined}
              >
                <input
                  type="checkbox"
                  checked={draft.projects.includes(p.id)}
                  onChange={() => toggleProject(p.id)}
                  data-testid={`hq-instruction-project-${p.id}`}
                />
                {p.name}
              </label>
            ))}
          </div>
        )}
        <span className={styles.fieldNote}>
          {t("hqSettings.initiative.editor.projectsNote", { max: limits.projects })}
        </span>
      </fieldset>
      <label className={styles.initiativeChip} data-on={draft.paused || undefined}>
        <input
          type="checkbox"
          checked={draft.paused}
          onChange={(e) => setDraft({ ...draft, paused: e.currentTarget.checked })}
          data-testid="hq-instruction-paused"
        />
        {t("hqSettings.initiative.editor.paused")}
      </label>
      <p className={styles.hint}>{t("hqSettings.initiative.editor.revisionNote")}</p>
      <div className={styles.twofaActions}>
        <button type="button" className={styles.secBtnGhost} onClick={onCancel} disabled={busy}>
          {t("hqSettings.initiative.editor.cancel")}
        </button>
        <button
          type="submit"
          className={styles.secBtn}
          disabled={!ready || busy}
          data-testid="hq-instruction-save"
        >
          {t("hqSettings.initiative.editor.save")}
        </button>
      </div>
    </form>
  );
}

export function HqInitiativeSettings() {
  const t = useT();
  const live = useRef(true);
  const [state, setState] = useState<HqInitiative | null>(null);
  const [projects, setProjects] = useState<ProjectEntity[]>([]);
  const [spots, setSpots] = useState<MailSpot[]>([]);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  const [editing, setEditing] = useState<HqInstruction | "new" | null>(null);
  const [digestOn, setDigestOn] = useState(false);
  const [digest, setDigest] = useState("08:00");

  const load = useCallback(async () => {
    try {
      const next = await api.hqInitiative();
      if (!isInitiative(next)) throw new Error("unreadable");
      if (live.current) {
        setState(next);
        // An open editor follows the instruction as it is now: its revision (the next save's
        // compare-and-set) and, keyed on it, its fields. Gone elsewhere: the editor closes.
        setEditing((e) =>
          e === null || e === "new" ? e : (next.instructions.find((i) => i.id === e.id) ?? null),
        );
        setDigestOn(next.digest_at !== null);
        setDigest(next.digest_at ?? "08:00");
        setReadError(false);
        setError(null);
        setStale(false);
      }
    } catch {
      if (live.current) setReadError(true);
    }
    try {
      const r = await api.projectEntities();
      if (live.current) setProjects(Array.isArray(r?.projects) ? r.projects : []);
    } catch {
      /* the editor says there are no projects to pick */
    }
  }, []);

  // Read when the editor opens, not only with the page: the mailbox may have been connected further
  // up this same page a moment ago. Any folder of a mailbox HQ reads can start an instruction
  // (#3039), so each server is asked for its folders; none waits for another.
  const loadSpots = useCallback(async () => {
    try {
      const r = await api.connectors();
      const boxes = r.instances.filter((i) => i.enabled.read && i.folders);
      const known = new Map(boxes.map((i) => [i.id, i.folders ?? []]));
      const show = () => {
        if (!live.current) return;
        setSpots(
          boxes.flatMap((i) =>
            (known.get(i.id) ?? []).map((f) => ({
              connector: i.id,
              folder: f.name,
              label: f.label,
              account: i.tested?.login ?? "",
            })),
          ),
        );
      };
      show();
      for (const i of boxes)
        api.connectorFolders(i.id).then(
          (got) => {
            known.set(i.id, got.folders);
            show();
          },
          () => {
            /* that server doesn't answer now: only the folders it is known to have */
          },
        );
    } catch {
      /* no mailbox is offered as a trigger */
    }
  }, []);
  const open = editing !== null;
  useEffect(() => {
    void loadSpots();
  }, [loadSpots, open]);

  useEffect(() => {
    live.current = true;
    // The first read of a server setting: every setState in it lands after an await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  const run = async (work: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (e) {
      if (!live.current) return false;
      if (e instanceof ApiError && e.status === 409) {
        setStale(true);
        setError(keep("hqSettings.initiative.stale"));
      } else setError(e instanceof Error ? e.message : keep("hqSettings.initiative.saveFailed"));
      return false;
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const save = (patch: Omit<HqInitiativePatch, "revision">) =>
    state &&
    void run(async () => {
      const next = await api.setHqInitiative({ revision: state.revision, ...patch });
      if (live.current && isInitiative(next)) setState(next);
    });
  const pause = () =>
    void run(async () => {
      const next = await api.pauseHqInitiative();
      if (live.current && isInitiative(next)) setState(next);
    });
  const saveInstruction = (draft: HqInstructionDraft) =>
    void run(async () => {
      if (editing && editing !== "new") await api.updateHqInstruction(editing.id, editing.revision, draft);
      else await api.createHqInstruction(draft);
      if (live.current) setEditing(null);
      await load();
    });
  const remove = (i: HqInstruction) =>
    void run(async () => {
      await api.deleteHqInstruction(i.id, i.revision);
      await load();
    });

  const off = busy || stale || !state;
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const on = state?.state === "on";

  return (
    <section className={styles.section} aria-labelledby="hq-initiative-h" data-testid="hq-initiative">
      <h2 id="hq-initiative-h">{t("hqSettings.initiative.title")}</h2>
      <p className={styles.hint}>
        {rich(t("hqSettings.initiative.hint"), [(s) => <b>{s}</b>])}
      </p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.initiative.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.initiative.reload")}
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-initiative-unreadable">
          {t("hqSettings.initiative.unreadable")}
        </p>
      )}
      {state && (
        <>
          {state.runs === false && (
            <p className={styles.authorityLater} data-testid="hq-initiative-later">
              {t("hqSettings.initiative.later")}
            </p>
          )}
          <label
            className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-initiative-switch"
          >
            <span className={styles.authorityUntrustedText} id="hq-initiative-switch-hint">
              {rich(
                state.state === "on"
                  ? t("hqSettings.initiative.switchOn")
                  : state.state === "off"
                    ? t("hqSettings.initiative.switchOff")
                    : state.state === "needs_consent"
                      ? t("hqSettings.initiative.switchNeedsConsent")
                      : t("hqSettings.initiative.switchName"),
                [(s) => <b>{s}</b>],
              )}
            </span>
            <Stamp tone={on ? "down" : undefined}>
              {on ? t("hqSettings.initiative.stampOn") : state.state === "off" ? t("hqSettings.initiative.stampOff") : t("hqSettings.initiative.stampHeld")}
            </Stamp>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.enabled}
              disabled={off}
              aria-describedby="hq-initiative-switch-hint"
              aria-label={t("hqSettings.initiative.switchLabel")}
              onChange={(e) => save({ enabled: e.currentTarget.checked })}
            />
          </label>
          {state.enabled && (
            <div className={styles.twofaActions}>
              <button
                type="button"
                className={styles.secBtnGhost}
                onClick={pause}
                disabled={busy}
                data-testid="hq-initiative-pause"
              >
                {t("hqSettings.initiative.pause")}
              </button>
            </div>
          )}
          <div className={styles.initiativeLimits}>
            <label className={styles.initiativeChip} data-on={digestOn || undefined}>
              <input
                type="checkbox"
                checked={digestOn}
                disabled={off}
                onChange={(e) => setDigestOn(e.currentTarget.checked)}
                data-testid="hq-initiative-digest-on"
              />
              {t("hqSettings.initiative.digest")}
            </label>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>{t("hqSettings.initiative.editor.at")}</span>
              <input
                type="time"
                className={styles.aiInput}
                value={digest}
                disabled={off || !digestOn}
                onChange={(e) => setDigest(e.currentTarget.value)}
                data-testid="hq-initiative-digest"
              />
            </label>
            <button
              type="button"
              className={styles.secBtnGhost}
              disabled={
                off ||
                (digestOn ? digest : null) === state.digest_at ||
                (digestOn && !/^\d\d:\d\d$/.test(digest))
              }
              onClick={() => save({ digest_at: digestOn ? digest : null })}
              data-testid="hq-initiative-digest-save"
            >
              {t("hqSettings.initiative.digestSave")}
            </button>
          </div>
          <p className={styles.hint}>
            {t("hqSettings.initiative.digestNote")}
          </p>

          <h3 className={styles.subhead}>{t("hqSettings.initiative.strictTitle")}</h3>
          <label
            className={`${styles.authorityUntrusted} ${state.strict ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-initiative-strict"
          >
            <span className={styles.authorityUntrustedText} id="hq-initiative-strict-hint">
              {rich(state.strict ? t("hqSettings.initiative.strictOn") : t("hqSettings.initiative.strictOff"), [
                (s) => <b>{s}</b>,
              ])}
            </span>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.strict}
              disabled={off}
              aria-describedby="hq-initiative-strict-hint"
              aria-label={t("hqSettings.initiative.strictLabel")}
              onChange={(e) => save({ strict: e.currentTarget.checked })}
            />
          </label>
          {state.strict && (
            <ul className={styles.authorityRows} aria-label={t("hqSettings.initiative.rowsLabel")}>
              {ROWS.map((c) => {
                const value: HqAuthorityValue = state.classes[c.id] ?? "ask";
                const nameId = `hq-initiative-${c.id}`;
                return (
                  <li
                    key={c.id}
                    className={`${styles.authorityRow} ${c.risky ? styles.authorityRisky : ""}`}
                    data-testid={`hq-initiative-row-${c.id}`}
                  >
                    <div className={styles.authorityMain}>
                      <span className={styles.authorityName} id={nameId}>
                        {c.label}
                        {c.risky ? <Stamp tone="down">{t("hqSettings.initiative.risky")}</Stamp> : null}
                      </span>
                      <span className={styles.authorityExamples}>{c.examples}</span>
                    </div>
                    <div className={styles.aiSeg} role="radiogroup" aria-labelledby={nameId}>
                      {(["ask", "act"] as const).map((v) => (
                        <button
                          key={v}
                          type="button"
                          role="radio"
                          aria-checked={value === v}
                          disabled={off}
                          onClick={() => value !== v && save({ classes: { [c.id]: v } })}
                        >
                          {v === "ask" ? t("hqSettings.initiative.ask") : t("hqSettings.initiative.act")}
                        </button>
                      ))}
                    </div>
                  </li>
                );
              })}
              <li className={styles.authorityRow} data-testid="hq-initiative-row-locked">
                <div className={styles.authorityMain}>
                  <span className={styles.authorityName}>{t("hqSettings.initiative.lockedRow")}</span>
                  <span className={styles.authorityExamples}>
                    {t("hqSettings.initiative.lockedRowExamples")}
                  </span>
                </div>
                <span className={styles.authorityFixed}>{t("hqSettings.initiative.alwaysCard")}</span>
              </li>
            </ul>
          )}
          <p className={styles.hint}>
            {t("hqSettings.initiative.untrustedNote")}
          </p>

          <h3 className={styles.subhead}>{t("hqSettings.initiative.instructions")}</h3>
          {state.instructions.length === 0 && editing === null && (
            <p className={styles.hint} data-testid="hq-instructions-empty">
              {t("hqSettings.initiative.instructionsEmpty")}
            </p>
          )}
          <ul className={styles.initiativeList} aria-label={t("hqSettings.initiative.instructions")}>
            {state.instructions.map((i) => (
              <li key={i.id} className={styles.initiativeItem} data-testid={`hq-instruction-${i.id}`}>
                <span className={styles.authorityName}>
                  {i.title}
                  {i.paused ? <Stamp>{t("hqSettings.initiative.stampPaused")}</Stamp> : null}
                  <span className={styles.initiativeMeta}>{t("hqSettings.initiative.revision", { revision: i.revision })}</span>
                </span>
                <span className={styles.initiativeBody}>{i.text}</span>
                <span className={styles.initiativeMeta}>
                  {i.triggers.map((x) => triggerWords(t, x, spots)).join(" · ")}
                  {" · "}
                  {i.projects.map((p) => names.get(p) ?? p).join(", ")}
                  {i.next_due ? ` · ${t("hqSettings.initiative.nextDue", { when: when(i.next_due) })}` : ""}
                </span>
                {editing !== null && editing !== "new" && editing.id === i.id ? (
                  <Editor
                    key={i.revision}
                    initial={{
                      title: i.title,
                      text: i.text,
                      triggers: i.triggers,
                      projects: i.projects,
                      paused: i.paused,
                    }}
                    projects={projects}
                    spots={spots}
                    limits={state.limits}
                    busy={busy}
                    onSave={saveInstruction}
                    onCancel={() => setEditing(null)}
                  />
                ) : (
                  <div className={styles.twofaActions}>
                    <button
                      type="button"
                      className={styles.secBtnGhost}
                      disabled={off || editing !== null}
                      onClick={() => setEditing(i)}
                    >
                      {t("hqSettings.initiative.edit")}
                    </button>
                    <button
                      type="button"
                      className={styles.secBtnGhost}
                      disabled={off || editing !== null}
                      onClick={() => remove(i)}
                    >
                      {t("hqSettings.initiative.delete")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {editing === "new" ? (
            <Editor
              initial={EMPTY}
              projects={projects}
              spots={spots}
              limits={state.limits}
              busy={busy}
              onSave={saveInstruction}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <div className={styles.twofaActions}>
              <button
                type="button"
                className={styles.secBtn}
                disabled={off || editing !== null}
                onClick={() => setEditing("new")}
                data-testid="hq-instruction-new"
              >
                {t("hqSettings.initiative.new")}
              </button>
            </div>
          )}
          <HqFollowupsList on={on} names={names} />
          <HqSetupsList />
        </>
      )}
      {error && (
        <div role="alert" className={styles.err}>
          <p>{said(t, error)}</p>
          {stale && (
            <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
              {t("hqSettings.initiative.reload")}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
