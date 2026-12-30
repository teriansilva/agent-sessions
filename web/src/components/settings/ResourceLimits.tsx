import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { reserveHelp, reserveProblem } from "../../lib/automationQueue";
import { capacityReason, gib, openSessionLimit } from "../../lib/sessionLimit";
import type {
  Resources,
  ResourceValues,
  SessionCapacityFacts,
} from "../../types/resources";
import styles from "./ResourceLimits.module.css";

/** `label` and `help` are kept messages (`help` null when the field has none), rendered with the
 *  card's `t`. */
const fields: { key: keyof ResourceValues; label: Said; help: Said | null }[] = [
  {
    key: "max_sessions",
    label: keep("maintenance.limits.maxSessions"),
    help: null,
  },
  {
    // #2422: slots only an automation may take; its hint is the reservation's consequence.
    key: "session_reserved_automations",
    label: keep("maintenance.limits.reserved"),
    help: null,
  },
  {
    // #2994: a session per step, so it sits below the session limit.
    key: "mission_steps",
    label: keep("maintenance.limits.missionSteps"),
    help: keep("maintenance.limits.missionStepsHelp"),
  },
  {
    key: "api_memory_gib",
    label: keep("maintenance.limits.apiMemory"),
    help: keep("maintenance.limits.apiMemoryHelp"),
  },
  {
    key: "console_tasks",
    label: keep("maintenance.limits.consoleTasks"),
    help: keep("maintenance.limits.consoleTasksHelp"),
  },
  {
    key: "api_tasks",
    label: keep("maintenance.limits.apiTasks"),
    help: keep("maintenance.limits.apiTasksHelp"),
  },
  {
    key: "library_threads",
    label: keep("maintenance.limits.libraryThreads"),
    help: keep("maintenance.limits.libraryThreadsHelp"),
  },
];
type Draft = Record<keyof ResourceValues, string>;
const draftOf = (values: ResourceValues): Draft => ({
  console_tasks: String(values.console_tasks),
  api_tasks: String(values.api_tasks),
  library_threads: String(values.library_threads),
  api_memory_gib: String(values.api_memory_gib),
  max_sessions: String(values.max_sessions),
  session_reserved_automations: String(values.session_reserved_automations),
  mission_steps: String(values.mission_steps),
});
/** The two session-limit fields, side by side; every other field lives elsewhere on the card. */
const SESSION_KEYS: (keyof ResourceValues)[] = ["max_sessions", "session_reserved_automations"];
/** Fields with a row of their own, below the session limit. */
const OWN_ROW: (keyof ResourceValues)[] = ["mission_steps", "api_memory_gib"];

/** What the host offers and what was picked for it: Settings and first-time setup read the same. */
export function SessionCapacityFactsRow({
  capacity,
  label,
}: {
  capacity: SessionCapacityFacts;
  label: string;
}) {
  const t = useT();
  return (
    <dl className={styles.spec} data-testid="session-capacity-facts">
      <div>
        <dd>{capacity.cpus ?? "?"}</dd>
        <dt>{t("maintenance.limits.cpus")}</dt>
      </div>
      <div>
        <dd>{capacity.memory_bytes === null ? "?" : gib(capacity.memory_bytes)}</dd>
        <dt>{t("maintenance.limits.memory")}</dt>
      </div>
      <div className={styles.picked}>
        <dd>{capacity.recommended}</dd>
        <dt>{label}</dt>
      </div>
    </dl>
  );
}

export function ResourceLimits() {
  const t = useT();
  const [data, setData] = useState<Pick<Resources, "settings"> | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [edited, setEdited] = useState<
    Partial<Record<keyof ResourceValues, boolean>>
  >({});
  const [error, setError] = useState<Said>("");
  const [message, setMessage] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  function refresh() {
    setLoading(true);
    setReload((n) => n + 1);
  }

  useEffect(() => {
    let active = true;
    api
      .resources()
      .then((response) => {
        if (!active) return;
        setData(response);
        // Explicit refresh does not overwrite a form the operator is editing.
        setDraft((previous) => previous ?? draftOf(response.settings.values));
        setError("");
      })
      .catch((e: unknown) => {
        if (active) {
          setError(
            e instanceof Error
              ? e.message
              : keep("maintenance.limits.readFailed"),
          );
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [reload]);

  const inBounds = (key: keyof ResourceValues) =>
    !!data &&
    !!draft &&
    /^\d+$/.test(draft[key]) &&
    Number(draft[key]) >= data.settings.bounds[key].min &&
    Number(draft[key]) <= data.settings.bounds[key].max;
  // The server refuses a reserve above the limit in force after the save (422) and stays the
  // authority; this only keeps an obviously refused save from being sent, and says why.
  const reserveRefusal =
    data &&
    draft &&
    (edited.max_sessions || edited.session_reserved_automations) &&
    inBounds("max_sessions") &&
    inBounds("session_reserved_automations")
      ? reserveProblem(
          Number(draft.max_sessions),
          Number(draft.session_reserved_automations),
          "session limit",
        )
      : "";
  const valid =
    data && draft && fields.every(({ key }) => inBounds(key)) && !reserveRefusal;
  async function save() {
    if (!valid || !data || !draft || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    // A displayed fallback is not an edit. In particular, saving an API/library
    // change must preserve an untouched legacy console percentage or infinity.
    const patch: Partial<ResourceValues> = {};
    for (const { key } of fields) {
      if (
        edited[key] &&
        (Number(draft[key]) !== data.settings.values[key] ||
          data.settings.sources[key] !== "settings")
      )
        patch[key] = Number(draft[key]);
    }
    if (Object.keys(patch).length === 0) {
      setBusy(false);
      setEdited({});
      setMessage(keep("maintenance.limits.unchanged"));
      return;
    }
    try {
      const result = await api.setResources(patch);
      setData((previous) =>
        previous ? { ...previous, settings: result.settings } : previous,
      );
      setDraft(draftOf(result.settings.values));
      setEdited({});
      setMessage(keep("maintenance.limits.saved"));
    } catch (e: unknown) {
      setError(
        e instanceof Error ? e.message : keep("maintenance.limits.saveFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  /** The reservation's hint: what it leaves for every other start, from the draft while it is
   *  a valid pair, else from what is in force. */
  function reserveHint(): string {
    if (!data || !draft) return "";
    const pair =
      !reserveRefusal &&
      inBounds("max_sessions") &&
      inBounds("session_reserved_automations");
    const max = pair ? Number(draft.max_sessions) : data.settings.values.max_sessions;
    const reserved = pair
      ? Number(draft.session_reserved_automations)
      : (data.settings.reserved_effective ?? data.settings.values.session_reserved_automations);
    return t("maintenance.limits.reserveHint", { help: reserveHelp(max, reserved, "sessions") });
  }

  /** A field's recommendation and range, as the card prints them. */
  const recommended = (key: keyof ResourceValues) =>
    data
      ? {
          recommended: data.settings.recommended[key].toLocaleString(),
          min: data.settings.bounds[key].min.toLocaleString(),
          max: data.settings.bounds[key].max.toLocaleString(),
        }
      : {};

  function renderField(field: (typeof fields)[number]) {
    if (!data || !draft) return null;
    const { key } = field;
    const label = said(t, field.label);
    const help = said(t, field.help);
    const reserve = key === "session_reserved_automations";
    return (
      <label key={key}>
        <span>{label}</span>
        <input
          type="number"
          inputMode="numeric"
          min={data.settings.bounds[key].min}
          max={data.settings.bounds[key].max}
          step="1"
          required
          value={draft[key]}
          disabled={busy}
          aria-invalid={reserve && reserveRefusal ? true : undefined}
          onChange={(event) => {
            setDraft({ ...draft, [key]: event.target.value });
            setEdited((previous) => ({ ...previous, [key]: true }));
            setMessage("");
          }}
        />
        {reserve ? (
          <small data-testid="session-reserve-help">{reserveHint()}</small>
        ) : (
          <small>
            {help}
            {help ? " " : ""}
            {key === "max_sessions"
              ? t("maintenance.limits.recommendedSystem", recommended(key))
              : t("maintenance.limits.recommended", recommended(key))}
          </small>
        )}
      </label>
    );
  }

  return (
    <>
      <section className={styles.card} aria-labelledby="resources-heading">
        <h2 id="resources-heading">{t("maintenance.limits.title")}</h2>
        <p className={styles.hint}>{t("maintenance.limits.hint")}</p>
        {error && (
          <p className={styles.notice} role="alert">
            {said(t, error)}
          </p>
        )}
        {!data && loading && <p role="status">{t("maintenance.limits.loading")}</p>}
        {!data && !loading && (
          <button type="button" className={styles.secondary} onClick={refresh}>
            {t("maintenance.limits.retry")}
          </button>
        )}
        {data && draft && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div
              className={`${styles.memory} ${styles.pair}`}
              data-testid="session-limit-card"
            >
              <h3>
                {t("maintenance.limits.sessionLimit")}
                {data.settings.running !== null && (
                  <span> · {t("maintenance.limits.running", { n: data.settings.running })}</span>
                )}
              </h3>
              <p className={styles.hint}>{t("maintenance.limits.sessionLimitHint")}</p>
              <SessionCapacityFactsRow
                capacity={data.settings.capacity}
                label={t("maintenance.limits.recommendedLabel")}
              />
              <p className={styles.hint}>
                {capacityReason(data.settings.capacity)}
              </p>
              <div className={styles.pairFields}>
                {fields
                  .filter(({ key }) => SESSION_KEYS.includes(key))
                  .map(renderField)}
              </div>
              {reserveRefusal && (
                <p
                  className={styles.notice}
                  role="alert"
                  data-testid="session-reserve-refusal"
                >
                  {reserveRefusal}
                </p>
              )}
              {Number(draft.max_sessions) >
                data.settings.recommended.max_sessions && (
                <p className={styles.notice}>
                  {t("maintenance.limits.aboveRecommendation", { n: draft.max_sessions })}
                </p>
              )}
              {data.settings.running !== null &&
                data.settings.running >
                  data.settings.recommended.max_sessions && (
                  <p className={styles.notice}>
                    {t("maintenance.limits.runningAbove", {
                      running: data.settings.running,
                      recommended: data.settings.recommended.max_sessions,
                    })}
                  </p>
                )}
              <button
                type="button"
                className={styles.secondary}
                data-testid="session-limit-see-running"
                onClick={() => openSessionLimit()}
              >
                {t("maintenance.limits.seeRunning")}
              </button>
            </div>
            {OWN_ROW.map((own) => (
              <div key={own} className={styles.memory}>
                {fields.filter(({ key }) => key === own).map(renderField)}
              </div>
            ))}
            <p className={styles.hint}>{t("maintenance.limits.memoryHint")}</p>
            <details className={styles.advanced}>
              <summary>{t("maintenance.limits.advanced")}</summary>
              <div className={styles.fields}>
                {fields
                  .filter(
                    ({ key }) =>
                      !OWN_ROW.includes(key) && !SESSION_KEYS.includes(key),
                  )
                  .map(renderField)}
              </div>
              {data.settings.sources.console_tasks === "environment" && (
                <div className={styles.notice}>
                  <p>
                    {t("maintenance.limits.hostOverride", {
                      value: data.settings.console_tasks_max,
                    })}
                  </p>
                  <p>
                    {edited.console_tasks
                      ? t("maintenance.limits.overrideReplaced")
                      : t("maintenance.limits.overrideKept")}
                  </p>
                  <button
                    className={styles.secondary}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (edited.console_tasks)
                        setDraft({
                          ...draft,
                          console_tasks: String(
                            data.settings.values.console_tasks,
                          ),
                        });
                      setEdited((previous) => ({
                        ...previous,
                        console_tasks: !previous.console_tasks,
                      }));
                      setMessage("");
                    }}
                  >
                    {edited.console_tasks
                      ? t("maintenance.limits.keepOverride")
                      : t("maintenance.limits.useConsoleValue")}
                  </button>
                </div>
              )}
              {data.settings.notice && (
                <p className={styles.notice}>{data.settings.notice}</p>
              )}
              {!!data.settings.library_overrides.length && (
                <details>
                  <summary>
                    {t("maintenance.limits.libraryOverrides", {
                      n: data.settings.library_overrides.length,
                    })}
                  </summary>
                  <p className={styles.hint}>{t("maintenance.limits.libraryOverridesHint")}</p>
                  <ul>
                    {data.settings.library_overrides.map((override) => (
                      <li key={override.name}>
                        <code>{override.name}</code>: {override.value}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </details>
            <div className={styles.actions}>
              <button
                className={styles.primary}
                type="submit"
                disabled={!valid || busy || loading}
              >
                {busy ? t("maintenance.saving") : t("maintenance.limits.save")}
              </button>
              <button
                className={styles.secondary}
                type="button"
                disabled={busy}
                onClick={() => {
                  setDraft(draftOf(data.settings.recommended));
                  setEdited({
                    console_tasks: true,
                    api_tasks: true,
                    mission_steps: true,
                    library_threads: true,
                    api_memory_gib: true,
                    max_sessions: true,
                    session_reserved_automations: true,
                  });
                  setMessage(keep("maintenance.limits.restored"));
                }}
              >
                {t("maintenance.limits.restore")}
              </button>
            </div>
            <p className={styles.hint}>{t("maintenance.limits.keepLimits")}</p>
            {message && <p role="status">{said(t, message)}</p>}
          </form>
        )}
      </section>
    </>
  );
}
