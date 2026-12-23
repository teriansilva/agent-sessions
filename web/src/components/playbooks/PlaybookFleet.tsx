import { useCallback, useState } from "react";
import { ApiError, api } from "../../lib/api";
import type {
  PlaybookFleetResult,
  PlaybookVerify,
} from "../../types/playbooks";
import { PlaybookDialog } from "./PlaybookDialog";
import { errorSaid, usePlaybookRead } from "./usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbooks.module.css";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

type Translate = ReturnType<typeof useT>;

/** A fleet update's outcome, one line per project, in the active language. */
function describeOutcome(
  t: Translate,
  name: (id: string) => string,
  value: PlaybookFleetResult,
): string {
  return value.projects.length
    ? value.projects
        .map((p) =>
          p.detail
            ? t("playbooks.fleet.outcomeDetail", {
                name: name(p.project_id),
                outcome: p.outcome,
                detail: p.detail,
              })
            : t("playbooks.fleet.outcome", {
                name: name(p.project_id),
                outcome: p.outcome,
              }),
        )
        .join("; ")
    : t("playbooks.fleet.noneUpdated");
}

type Attempt = { digest: string; operationId: string };
const attemptKey = (id: string) => `battlelab.playbook-fleet.${id}`;
function savedAttempt(id: string): Attempt | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(attemptKey(id)) || "null");
    return value &&
      /^[a-f0-9]{64}$/.test(value.digest) &&
      /^[a-f0-9-]{36}$/.test(value.operationId)
      ? value
      : null;
  } catch {
    return null;
  }
}

export function PlaybookFleetView({ id }: { id: string }) {
  const t = useT();
  const fleet = usePlaybookRead(
    useCallback(() => api.playbookProjects(id), [id]),
  );
  const names = usePlaybookRead(useCallback(() => api.projectEntities(), []));
  const [opening, setOpening] = useState<HTMLElement | null>(null);
  const [notice, setNotice] = useState<PlaybookFleetResult | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(() =>
    savedAttempt(id),
  );
  function remember(next: Attempt | null) {
    // Persist only the operation identity, never file contents, variables or the review diff.
    // If browser storage refuses the write, do not submit an update whose retry would be lost.
    if (next) sessionStorage.setItem(attemptKey(id), JSON.stringify(next));
    else sessionStorage.removeItem(attemptKey(id));
    setAttempt(next);
  }
  const name = (pid: string) =>
    names.data?.projects.find((p) => p.id === pid)?.name || pid;
  return (
    <section className={styles.section}>
      <div className={styles.header}>
        <div>
          <h2>{t("playbooks.fleet.heading")}</h2>
          <p>{t("playbooks.fleet.intro")}</p>
        </div>
        <button
          className={buttons.primary}
          disabled={
            !attempt &&
            (!fleet.data?.projects.some((p) => p.update_available) ||
              !!fleet.error ||
              fleet.loading)
          }
          onClick={(e) => setOpening(e.currentTarget)}
        >
          {attempt ? t("playbooks.fleet.resume") : t("playbooks.fleet.open")}
        </button>
      </div>
      {notice && <p role="status">{describeOutcome(t, name, notice)}</p>}
      {fleet.loading && !fleet.data && <p>{t("playbooks.fleet.loading")}</p>}
      {fleet.error && (
        <div role="alert">
          {fleet.error}
          <button className={buttons.ghost} onClick={() => void fleet.reload()}>
            {t("playbooks.fleet.reload")}
          </button>
        </div>
      )}
      {fleet.data && !fleet.data.projects.length && (
        <p>{t("playbooks.fleet.empty")}</p>
      )}
      <div className={styles.fleet}>
        {fleet.data?.projects.map((p) => (
          <ProjectRow
            key={`${p.project_id}:${p.deployment_id}:${p.revision}`}
            row={p}
            name={name(p.project_id)}
          />
        ))}
      </div>
      {opening && (
        <FleetUpdate
          id={id}
          attempt={attempt}
          remember={remember}
          name={name}
          returnFocusTo={opening}
          onClose={() => setOpening(null)}
          onDone={(outcome) => {
            setNotice(outcome);
            setOpening(null);
            void fleet.reload();
          }}
        />
      )}
    </section>
  );
}

function ProjectRow({
  row,
  name,
}: {
  row: {
    project_id: string;
    deployment_id: string;
    state: string;
    revision: string | null;
    update_available: boolean;
  };
  name: string;
}) {
  const t = useT();
  const [result, setResult] = useState<PlaybookVerify | null>(null);
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  async function verify() {
    setBusy(true);
    setError("");
    try {
      const r = await api.verifyPlaybook(row.project_id);
      if (r.deployment_id !== row.deployment_id) {
        setResult(null);
        setError(keep("playbooks.fleet.deploymentChanged"));
      } else setResult(r);
    } catch (e) {
      setError(errorSaid(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className={styles.project} data-testid={`fleet-${row.project_id}`}>
      <div>
        <strong>{name}</strong>
        <p>
          {row.state} ·{" "}
          <span className={row.update_available ? styles.warn : ""}>
            {row.update_available ? t("playbooks.fleet.updateAvailable") : t("playbooks.fleet.current")}
          </span>
        </p>
        <p title={row.revision || t("playbooks.fleet.revisionUnavailable")}>
          {rich(
            t(
              "playbooks.fleet.deployedRevision",
              protect({
                revision: row.revision?.slice(0, 12) || t("playbooks.fleet.notRecorded"),
              }),
            ),
            [(x) => <code>{x}</code>],
          )}
        </p>
      </div>
      <div>
        <p
          className={
            error || (result && !result.ok)
              ? styles.warn
              : result
                ? styles.good
                : ""
          }
        >
          {error
            ? t("playbooks.fleet.verifyUnavailable")
            : result
              ? result.ok
                ? t("playbooks.fleet.verified")
                : t("playbooks.fleet.needsAttention")
              : t("playbooks.fleet.notVerified")}
        </p>
        {result?.checks.materials ? (
          <p>
            {(() => {
              const drift =
                result.checks.materials.drift?.join(", ") ||
                (result.checks.materials.ok
                  ? t("playbooks.fleet.driftNone")
                  : t("playbooks.fleet.driftUnknown"));
              return error
                ? t("playbooks.fleet.previousDrift", { drift })
                : t("playbooks.fleet.drift", { drift });
            })()}
          </p>
        ) : (
          <p>{t("playbooks.fleet.driftNotChecked")}</p>
        )}
        {result &&
          Object.entries(result.checks)
            .filter(([k, v]) => k !== "materials" && v.ok === false)
            .map(([k, v]) => (
              <p key={k}>
                {k}: {v.missing?.join(", ") || v.error || t("playbooks.fleet.checkNeedsAttention")}
              </p>
            ))}
        {error && <p role="alert">{said(t, error)}</p>}
      </div>
      <button
        className={buttons.ghost}
        disabled={busy || row.state !== "applied"}
        onClick={() => void verify()}
      >
        {busy ? t("playbooks.fleet.verifying") : t("playbooks.fleet.verify")}
      </button>
    </article>
  );
}

function FleetUpdate({
  id,
  attempt,
  remember,
  name,
  returnFocusTo,
  onClose,
  onDone,
}: {
  id: string;
  name: (id: string) => string;
  returnFocusTo: HTMLElement;
  attempt: Attempt | null;
  remember: (next: Attempt | null) => void;
  onClose: () => void;
  onDone: (outcome: PlaybookFleetResult) => void;
}) {
  const t = useT();
  const review = usePlaybookRead(
    useCallback(
      () => (attempt ? Promise.resolve(null) : api.reviewPlaybookFleet(id)),
      [id, attempt],
    ),
  );
  const observed = usePlaybookRead(
    useCallback(
      () =>
        attempt
          ? api.playbookFleetOperation(id, attempt.operationId)
          : Promise.resolve(null),
      [id, attempt],
    ),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [result, setResult] = useState<PlaybookFleetResult | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  // Once sent, retries keep both the exact reviewed digest and operation id, even after a lost reply.
  const plan = review.data;
  const outcomes = result ?? observed.data;
  const complete =
    !!outcomes &&
    outcomes.projects.every(
      (p) => p.outcome === "applied" || p.outcome === "stale",
    );
  const eligible = plan?.projects.filter((p) => p.batchable) ?? [];
  function finish(value: PlaybookFleetResult) {
    if (
      value.projects.some(
        (p) => p.outcome === "failed" || p.outcome === "not-attempted",
      )
    ) {
      setResult(value);
      return;
    }
    remember(null);
    onDone(value);
  }
  async function apply() {
    if ((!plan && !attempt) || busy) return;
    const current = attempt ?? {
      digest: plan!.digest,
      operationId: crypto.randomUUID(),
    };
    setBusy(true);
    setError("");
    try {
      remember(current);
    } catch {
      setError(keep("playbooks.fleet.noStorage"));
      setBusy(false);
      return;
    }
    try {
      finish(
        await api.updatePlaybookFleet(id, current.digest, current.operationId),
      );
    } catch (e) {
      // A dropped response may have followed a committed update; observe before offering a retry.
      try {
        const settled = await api.playbookFleetOperation(
          id,
          current.operationId,
        );
        if (
          settled.projects.every(
            (p) => p.outcome === "applied" || p.outcome === "stale",
          )
        ) {
          finish(settled);
          return;
        }
        setResult(settled);
      } catch (observationError) {
        // A definite refusal before any journal existed needs a fresh, separately approved review.
        if (
          e instanceof ApiError &&
          e.status === 409 &&
          observationError instanceof ApiError &&
          observationError.status === 404
        ) {
          remember(null);
          setResult(null);
          setError(keep("playbooks.fleet.reviewAgain", { error: errorSaid(e) }));
          return;
        }
      }
      setError(keep("playbooks.fleet.retrySame", { error: errorSaid(e) }));
    } finally {
      setBusy(false);
    }
  }
  const confirm = attempt
    ? complete
      ? t("playbooks.fleet.closeCompleted")
      : t("playbooks.fleet.retry")
    : !plan
      ? t("playbooks.fleet.reviewRetry")
      : !eligible.length
        ? t("playbooks.fleet.closeReview")
        : t("playbooks.fleet.apply", {
            count: eligible.length,
            n: String(eligible.length),
          });
  return (
    <PlaybookDialog
      tag={t("playbooks.fleet.tag")}
      title={t("playbooks.fleet.title")}
      returnFocusTo={returnFocusTo}
      busy={busy || review.loading || observed.loading}
      confirmLabel={confirm}
      onCancel={onClose}
      onConfirm={() =>
        attempt
          ? complete
            ? finish(outcomes!)
            : void apply()
          : !plan
            ? void review.reload()
            : !eligible.length
              ? onClose()
              : void apply()
      }
    >
      <div className={styles.review}>
        <p>{t("playbooks.fleet.reviewIntro")}</p>
        {review.loading && <p>{t("playbooks.fleet.preparing")}</p>}
        {(review.error || error) && (
          <p role="alert" className={styles.error}>
            {said(t, error) || review.error}
          </p>
        )}
        {attempt && (
          <>
            <p>{t("playbooks.fleet.submitted")}</p>
            {observed.error && (
              <p role="alert">
                {t("playbooks.fleet.outcomeUnreadable", { error: observed.error })}
              </p>
            )}
            {outcomes && <p role="status">{describeOutcome(t, name, outcomes)}</p>}
            <button
              className={buttons.ghost}
              disabled={busy || observed.loading}
              onClick={() => {
                setResult(null);
                void observed.reload();
              }}
            >
              {t("playbooks.fleet.check")}
            </button>
          </>
        )}
        {!attempt &&
          plan?.projects.map((p) => (
            <section key={p.project_id}>
              <h3>{name(p.project_id)}</h3>
              <p className={p.batchable ? styles.good : styles.warn}>
                {p.batchable ? t("playbooks.fleet.ready") : t("playbooks.fleet.ownReview")}
              </p>
              {!!p.reasons.length && (
                <ul>
                  {p.reasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              )}
              {!!p.changes?.length && (
                <>
                  <button
                    className={buttons.ghost}
                    onClick={() =>
                      setExpanded((old) =>
                        old.includes(p.project_id)
                          ? old.filter((v) => v !== p.project_id)
                          : [...old, p.project_id],
                      )
                    }
                  >
                    {expanded.includes(p.project_id)
                      ? t("playbooks.fleet.hideChanges", { name: name(p.project_id) })
                      : t("playbooks.fleet.showChanges", { name: name(p.project_id) })}
                  </button>
                  {expanded.includes(p.project_id) &&
                    p.changes.map((change, i) => (
                      <div key={`${change.path}:${i}`}>
                        <p>
                          <code>{change.path}</code> · {change.action}
                        </p>
                        <pre>
                          {change.diff ||
                            JSON.stringify(
                              { before: change.before, after: change.after },
                              null,
                              2,
                            )}
                        </pre>
                      </div>
                    ))}
                </>
              )}
            </section>
          ))}
        {plan && !plan.projects.length && (
          <p>{t("playbooks.fleet.allCurrent")}</p>
        )}
      </div>
    </PlaybookDialog>
  );
}
