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

const ROWS: { id: HqInitiativeClass; label: string; examples: string; risky?: boolean }[] = [
  {
    id: "reversible",
    label: "Reversible changes",
    examples: "Rename, tag or move a session inside the instruction's projects.",
  },
  {
    id: "starts",
    label: "Starts or sends",
    examples: "Start or message an API session in the instruction's projects, hand it files.",
  },
  {
    id: "destructive",
    label: "Destructive",
    examples: "Archive or close a session, forget a memory note.",
    risky: true,
  },
];

const KINDS: { id: HqTriggerKind; label: string }[] = [
  { id: "schedule", label: "On a schedule" },
  { id: "session_finished", label: "A session finishes" },
  { id: "session_needs_you", label: "A session asks for you" },
  { id: "notification", label: "A notification" },
];

const EVERY: { id: HqScheduleEvery; label: string }[] = [
  { id: "day", label: "Every day" },
  { id: "weekday", label: "Every weekday" },
  { id: "week", label: "Every week" },
  { id: "month", label: "Every month" },
  { id: "hours", label: "Every few hours" },
];

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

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

/** One trigger in words, for the list. */
function triggerWords(t: HqTrigger): string {
  if (t.kind === "session_finished") return "When a session finishes";
  if (t.kind === "session_needs_you") return "When a session asks for you";
  if (t.kind === "notification") return "On a notification";
  if (t.every === "hours") return `Every ${t.hours ?? 1} h`;
  if (t.every === "week") return `Every ${WEEKDAYS[(t.day ?? 1) - 1]}, ${t.at}`;
  if (t.every === "month") return `Monthly on day ${t.day ?? 1}, ${t.at}`;
  if (t.every === "weekday") return `Weekdays, ${t.at}`;
  return `Every day, ${t.at}`;
}

const EMPTY: HqInstructionDraft = {
  title: "",
  text: "",
  triggers: [{ kind: "schedule", every: "day", at: "09:00" }],
  projects: [],
  paused: false,
};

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
  limits,
  busy,
  onSave,
  onCancel,
}: {
  initial: HqInstructionDraft;
  projects: ProjectEntity[];
  limits: HqInitiative["limits"];
  busy: boolean;
  onSave: (draft: HqInstructionDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<HqInstructionDraft>(initial);
  const sched = draft.triggers.find((t) => t.kind === "schedule");
  const has = (k: HqTriggerKind) => draft.triggers.some((t) => t.kind === k);
  const toggleKind = (k: HqTriggerKind) =>
    setDraft((d) => ({
      ...d,
      triggers: d.triggers.some((t) => t.kind === k)
        ? d.triggers.filter((t) => t.kind !== k)
        : [...d.triggers, k === "schedule" ? schedule({ kind: k }) : { kind: k }],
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
        <span className={styles.aiFieldLabel}>Name</span>
        <input
          className={styles.aiInput}
          value={draft.title}
          maxLength={limits.title}
          onChange={(e) => setDraft({ ...draft, title: e.currentTarget.value })}
          data-testid="hq-instruction-title"
        />
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>What HQ should do</span>
        <textarea
          className={`${styles.aiInput} ${styles.initiativeText}`}
          value={draft.text}
          maxLength={limits.text}
          rows={4}
          onChange={(e) => setDraft({ ...draft, text: e.currentTarget.value })}
          data-testid="hq-instruction-text"
        />
        <span className={styles.fieldNote}>
          In your words. Never put a password or key here; HQ refuses text that looks like one.
        </span>
      </label>
      <fieldset className={styles.initiativeSet}>
        <legend className={styles.aiFieldLabel}>When</legend>
        <div className={styles.initiativeChips}>
          {KINDS.map((k) => (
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
        {sched && (
          <div className={styles.initiativeSchedule}>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>Schedule</span>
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
                <span className={styles.aiFieldLabel}>Hours between</span>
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
                    <span className={styles.aiFieldLabel}>Day</span>
                    <select
                      className={styles.aiInput}
                      value={sched.day ?? 1}
                      onChange={(e) => setSchedule({ day: Number(e.currentTarget.value) })}
                    >
                      {WEEKDAYS.map((d, i) => (
                        <option key={d} value={i + 1}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {sched.every === "month" && (
                  <label className={styles.aiField}>
                    <span className={styles.aiFieldLabel}>Day of the month (1 to 28)</span>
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
                  <span className={styles.aiFieldLabel}>At</span>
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
        <legend className={styles.aiFieldLabel}>Projects it may work in</legend>
        {projects.length === 0 ? (
          <p className={styles.hint}>Create a project first: an instruction works only inside projects.</p>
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
          Up to {limits.projects}. What HQ watches; with stricter rules on, it acts only inside these.
        </span>
      </fieldset>
      <label className={styles.initiativeChip} data-on={draft.paused || undefined}>
        <input
          type="checkbox"
          checked={draft.paused}
          onChange={(e) => setDraft({ ...draft, paused: e.currentTarget.checked })}
          data-testid="hq-instruction-paused"
        />
        Paused
      </label>
      <p className={styles.hint}>Saving makes a new revision. A turn running on the old one stops acting.</p>
      <div className={styles.twofaActions}>
        <button type="button" className={styles.secBtnGhost} onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button
          type="submit"
          className={styles.secBtn}
          disabled={!ready || busy}
          data-testid="hq-instruction-save"
        >
          Save
        </button>
      </div>
    </form>
  );
}

export function HqInitiativeSettings() {
  const live = useRef(true);
  const [state, setState] = useState<HqInitiative | null>(null);
  const [projects, setProjects] = useState<ProjectEntity[]>([]);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        setError("This was changed elsewhere. Reload to see the current setting.");
      } else setError(e instanceof Error ? e.message : "That didn’t save. Try again.");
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
      <h2 id="hq-initiative-h">On its own</h2>
      <p className={styles.hint}>
        HQ starts a turn itself only from a standing instruction you wrote below, or for a
        follow-up it left itself (listed under them). What it reads
        while it works is untrusted. Every turn it starts is a conversation marked{" "}
        <b>started by HQ</b>, and every act lands in the acts log.
      </p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>This could not be read. HQ does nothing on its own until it can be.</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            Reload
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-initiative-unreadable">
          The stored instructions could not be read, so HQ does nothing on its own and nothing can
          be saved here.
        </p>
      )}
      {state && (
        <>
          {state.runs === false && (
            <p className={styles.authorityLater} data-testid="hq-initiative-later">
              HQ doesn&rsquo;t start turns on its own in this version. What you set here is kept.
            </p>
          )}
          <label
            className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-initiative-switch"
          >
            <span className={styles.authorityUntrustedText} id="hq-initiative-switch-hint">
              <b>HQ acts on its own</b>
              {state.state === "on" && ": on. Turning it off stops new turns at once."}
              {state.state === "off" &&
                ": off. Turning it on is your consent for the instructions below."}
              {state.state === "needs_consent" &&
                ": your password changed since you turned this on, so HQ does nothing on its own. Turn it off and on again to agree once more."}
            </span>
            <Stamp tone={on ? "down" : undefined}>{on ? "ON" : state.state === "off" ? "OFF" : "HELD"}</Stamp>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.enabled}
              disabled={off}
              aria-describedby="hq-initiative-switch-hint"
              aria-label="HQ acts on its own"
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
                Pause now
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
              Daily digest
            </label>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>At</span>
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
              Save digest
            </button>
          </div>
          <p className={styles.hint}>
            Without a digest HQ tells you when it has something to say, and stays quiet otherwise.
          </p>

          <h3 className={styles.subhead}>What a turn HQ started may do</h3>
          <label
            className={`${styles.authorityUntrusted} ${state.strict ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-initiative-strict"
          >
            <span className={styles.authorityUntrustedText} id="hq-initiative-strict-hint">
              <b>Stricter rules for what HQ starts itself</b>
              {state.strict
                ? ": on. The row below applies, and HQ acts only inside the projects an instruction names."
                : ": off. A turn HQ starts itself may do what the Authority setting above allows, like a turn you start."}
            </span>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.strict}
              disabled={off}
              aria-describedby="hq-initiative-strict-hint"
              aria-label="Stricter rules for what HQ starts itself"
              onChange={(e) => save({ strict: e.currentTarget.checked })}
            />
          </label>
          {state.strict && (
            <ul className={styles.authorityRows} aria-label="Authority for turns HQ starts itself">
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
                        {c.risky ? <Stamp tone="down">RISKY</Stamp> : null}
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
                          {v === "ask" ? "Ask" : "Act"}
                        </button>
                      ))}
                    </div>
                  </li>
                );
              })}
              <li className={styles.authorityRow} data-testid="hq-initiative-row-locked">
                <div className={styles.authorityMain}>
                  <span className={styles.authorityName}>External, widens access, runs commands</span>
                  <span className={styles.authorityExamples}>
                    HQ never sends anything to another service, widens access or runs commands
                    on a turn it started itself.
                  </span>
                </div>
                <span className={styles.authorityFixed}>Always a card</span>
              </li>
            </ul>
          )}
          <p className={styles.hint}>
            What HQ reads while it works (sessions, files, notifications) is untrusted, and the
            safeguards for it apply on every turn HQ starts itself.
          </p>

          <h3 className={styles.subhead}>Standing instructions</h3>
          {state.instructions.length === 0 && editing === null && (
            <p className={styles.hint} data-testid="hq-instructions-empty">
              No instructions yet. Without one, HQ starts a turn itself only for a follow-up it left
              itself.
            </p>
          )}
          <ul className={styles.initiativeList} aria-label="Standing instructions">
            {state.instructions.map((i) => (
              <li key={i.id} className={styles.initiativeItem} data-testid={`hq-instruction-${i.id}`}>
                <span className={styles.authorityName}>
                  {i.title}
                  {i.paused ? <Stamp>PAUSED</Stamp> : null}
                  <span className={styles.initiativeMeta}>rev {i.revision}</span>
                </span>
                <span className={styles.initiativeBody}>{i.text}</span>
                <span className={styles.initiativeMeta}>
                  {i.triggers.map(triggerWords).join(" · ")}
                  {" · "}
                  {i.projects.map((p) => names.get(p) ?? p).join(", ")}
                  {i.next_due ? ` · next ${when(i.next_due)}` : ""}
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
                      Edit
                    </button>
                    <button
                      type="button"
                      className={styles.secBtnGhost}
                      disabled={off || editing !== null}
                      onClick={() => remove(i)}
                    >
                      Delete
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
                disabled={off || editing !== null || state.instructions.length >= state.limits.instructions}
                onClick={() => setEditing("new")}
                data-testid="hq-instruction-new"
              >
                New instruction
              </button>
            </div>
          )}
          <HqFollowupsList on={on} names={names} />
          <HqSetupsList />
        </>
      )}
      {error && (
        <div role="alert" className={styles.err}>
          <p>{error}</p>
          {stale && (
            <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
              Reload
            </button>
          )}
        </div>
      )}
    </section>
  );
}
