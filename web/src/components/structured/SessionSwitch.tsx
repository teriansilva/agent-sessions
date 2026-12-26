/** Properties → Session → Run on (#2588): switch a running API session's account and its model +
 *  reasoning effort, for every client whose server says it can (`supported`, with the reason when
 *  not). The SPA names no client: what is offered, the accounts and the model list all come from
 *  `GET /api/structured/sessions/{key}/switch`, and the list is the one the chosen account is
 *  offered (a login lists its plan's models), read again whenever the account pick changes. The
 *  level follows the model, as in the new-session form.
 *
 *  Never mid-turn: while the session runs anything the controls stay visible but disabled, with
 *  the reason. A switch is asked first. The server refuses (409) if anything started meanwhile;
 *  otherwise the session's worker stops and its next message starts it again on the new choice,
 *  with its history. Labels, ids and model ids only. A retry of the same pick reuses its operation
 *  id, so a switch whose answer was lost is a replay on the server, never a second switch. */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import type { SessionSwitchView } from "../../types/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { Callsign } from "../hud/Panel";
import button from "../ui/actionButton.module.css";
import styles from "./SessionSwitch.module.css";

const DEFAULT = "default";

type Pick = { account: string; model: string; effort: string };

/** The pick the controls start from: what the session runs on now. */
function current(view: SessionSwitchView): Pick {
  return {
    account: view.account.current?.id ?? "",
    model: view.model.current.model ?? DEFAULT,
    effort: view.model.current.effort ?? DEFAULT,
  };
}

function accountWords(a: { id: string; label: string; email: string | null }, agent: string): Said {
  if (a.id === DEFAULT) return keep("structuredRail.switch.defaultLogin", { agent });
  return a.email && a.email !== a.label ? `${a.label} · ${a.email}` : a.label;
}

export function SessionSwitch({
  sessionKey,
  agent,
  busy,
  onSwitched,
}: {
  sessionKey: string;
  /** The console agent's display name ("Claude Code"). */
  agent: string;
  /** Why nothing can be switched right now (a turn runs, a message waits), or null. */
  busy: string | null;
  /** A switch landed: what the pane shows about the session's login is read again. */
  onSwitched?: () => void;
}) {
  const t = useT();
  // The view as read for one session: another session's never shows while this one loads.
  const [loaded, setLoaded] = useState<{ key: string; view: SessionSwitchView | null; failed: Said | null } | null>(
    null,
  );
  const view = loaded?.key === sessionKey ? loaded.view : null;
  const failed = loaded?.key === sessionKey ? loaded.failed : null;
  const setView = (v: SessionSwitchView) => setLoaded({ key: sessionKey, view: v, failed: null });
  const [pick, setPick] = useState<Pick | null>(null);
  // The model list of the picked account, when it is not the one the view was read for.
  // `failed`: why its list could not be asked for (the list itself then has no reason).
  const [listFor, setListFor] = useState<{ account: string; view: SessionSwitchView; failed?: Said } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<Said | null>(null);
  const [refused, setRefused] = useState<Said | null>(null);
  // The operation id of the pick being sent, kept until it lands (a lost answer retried replays).
  const attempt = useRef<{ pick: string; id: string } | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .structuredSwitchView(sessionKey)
      .then((v) => {
        if (!alive) return;
        setLoaded({ key: sessionKey, view: v, failed: null });
        setPick(current(v));
      })
      .catch(
        (e: unknown) =>
          alive &&
          setLoaded({ key: sessionKey, view: null, failed: e instanceof Error && e.message ? e.message : keep("structuredRail.switch.unavailable") }),
      );
    return () => {
      alive = false;
    };
  }, [sessionKey]);

  // Another account offers its own models: ask for its list once per pick.
  const picked = pick?.account ?? "";
  const ownAccount = view?.model.for_account ?? view?.account.current?.id ?? "";
  useEffect(() => {
    if (!view || !picked || picked === ownAccount || listFor?.account === picked) return;
    let alive = true;
    api
      .structuredSwitchView(sessionKey, picked)
      .then((v) => alive && setListFor({ account: picked, view: v }))
      .catch(
        (e: unknown) =>
          alive &&
          setListFor({
            account: picked,
            view: {
              ...view,
              model: {
                ...view.model,
                for_account: picked,
                list: { status: "unavailable", models: [], reason: null },
              },
            },
            failed: e instanceof Error && e.message ? e.message : keep("structuredRail.switch.notAsked"),
          }),
      );
    return () => {
      alive = false;
    };
  }, [view, picked, ownAccount, sessionKey, listFor?.account]);

  const list =
    picked && picked !== ownAccount
      ? listFor?.account === picked
        ? listFor.view.model.list
        : null
      : (view?.model.list ?? null);
  const listFailed = picked && picked !== ownAccount && listFor?.account === picked ? listFor.failed : undefined;
  const models = useMemo(() => (list?.status === "ok" ? list.models : []), [list]);
  const levels = useMemo(
    () => (pick && pick.model !== DEFAULT ? (models.find((m) => m.id === pick.model)?.efforts ?? []) : []),
    [models, pick],
  );

  if (failed) {
    return (
      <section aria-label={t("structuredRail.switch.title")} data-testid="session-switch">
        <Callsign as="h3" className={styles.head} title={t("structuredRail.switch.title")} />
        <p className={styles.note}>{t("structuredRail.switch.failed", { reason: said(t, failed) })}</p>
      </section>
    );
  }
  if (!view || !pick) {
    return (
      <section aria-label={t("structuredRail.switch.title")} data-testid="session-switch">
        <Callsign as="h3" className={styles.head} title={t("structuredRail.switch.title")} />
        <p className={styles.note}>{t("structuredRail.switch.checking")}</p>
      </section>
    );
  }

  const now = current(view);
  const accountChanged = view.account.supported && pick.account !== now.account;
  const modelChanged = pick.model !== now.model || pick.effort !== now.effort;
  const changed = accountChanged || (view.model.supported && modelChanged);
  // A model the picked account does not list (or a list that could not be read) cannot be sent.
  const listed = pick.model === DEFAULT || models.some((m) => m.id === pick.model);
  const levelOk = pick.effort === DEFAULT || levels.includes(pick.effort);
  const waitingList = !!picked && picked !== ownAccount && listFor?.account !== picked;
  const blocked = busy ?? (!changed ? null : !listed || !levelOk ? t("structuredRail.switch.pickOffered") : null);
  const disabled = !!busy || saving;
  const chosen = view.account.options.find((a) => a.id === pick.account);

  const apply = async () => {
    setSaving(true);
    setRefused(null);
    const sig = JSON.stringify({ ...pick, accountChanged, revision: view.revision });
    if (attempt.current?.pick !== sig) attempt.current = { pick: sig, id: crypto.randomUUID() };
    try {
      const next = await api.structuredSwitch(sessionKey, {
        operation_id: attempt.current.id,
        expected_revision: view.revision,
        ...(accountChanged ? { account: pick.account } : {}),
        model: pick.model === DEFAULT ? null : pick.model,
        effort: pick.effort === DEFAULT ? null : pick.effort,
      });
      attempt.current = null;
      onSwitched?.();
      setView(next);
      setPick(current(next));
      setListFor(null);
      setConfirming(false);
      const who = next.account.current ? accountWords(next.account.current, agent) : null;
      const what = next.model.current.model ?? keep("structuredRail.switch.agentDefaultModel");
      setDone(
        who ? keep("structuredRail.switch.doneTo", { who, what }) : keep("structuredRail.switch.done", { what }),
      );
    } catch (e) {
      setRefused(e instanceof Error && e.message ? e.message : keep("structuredRail.switch.refused"));
      setConfirming(false);
      if ((e as { status?: number } | null)?.status === 409) {
        // The session changed (another tab switched it, a turn started): show what it runs on
        // now. The pick stays as it was; sending it again is the operator's call.
        void api
          .structuredSwitchView(sessionKey)
          .then((v) => setView(v))
          .catch(() => undefined);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label={t("structuredRail.switch.title")} data-testid="session-switch">
      <Callsign
        as="h3"
        className={styles.head}
        title={t("structuredRail.switch.title")}
        value={t("structuredRail.switch.value")}
      />
      <div className={styles.fields}>
        <label className={styles.field}>
          <span className={styles.label}>{t("structuredRail.switch.account")}</span>
          {view.account.supported ? (
            <select
              aria-label={t("structuredRail.switch.account")}
              data-testid="session-switch-account"
              value={pick.account}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, account: e.target.value });
              }}
            >
              {!view.account.current && <option value="">{t("structuredRail.switch.accountRemoved")}</option>}
              {view.account.current?.id === DEFAULT && (
                <option value={DEFAULT}>{t("structuredRail.switch.defaultLogin", { agent })}</option>
              )}
              {view.account.options.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.usable}>
                  {a.usable
                    ? said(t, accountWords(a, agent))
                    : t("structuredRail.switch.accountUnusable", {
                        account: said(t, accountWords(a, agent)),
                        problem: a.problem ?? t("structuredRail.switch.cannotBeUsed"),
                      })}
                </option>
              ))}
            </select>
          ) : (
            <span className={styles.fixed} data-testid="session-switch-account-fixed">
              {view.account.current
                ? said(t, accountWords(view.account.current, agent))
                : t("structuredRail.switch.ownLogin", { agent })}
              <span className={styles.why}>{view.account.reason ?? t("structuredRail.switch.notOffered")}</span>
            </span>
          )}
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            {t("structuredRail.switch.model")}
            {waitingList && <span className={styles.status}>{t("structuredRail.switch.askingAccount")}</span>}
          </span>
          {view.model.supported ? (
            <select
              aria-label={t("structuredRail.switch.model")}
              data-testid="session-switch-model"
              value={pick.model}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, model: e.target.value, effort: DEFAULT });
              }}
            >
              <option value={DEFAULT}>{t("structuredRail.switch.modelDefault")}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                </option>
              ))}
              {pick.model !== DEFAULT && !models.some((m) => m.id === pick.model) && (
                <option value={pick.model}>
                  {waitingList
                    ? t("structuredRail.switch.modelChecking", { model: pick.model })
                    : t("structuredRail.switch.modelNotOffered", { model: pick.model })}
                </option>
              )}
            </select>
          ) : (
            <span className={styles.fixed} data-testid="session-switch-model-fixed">
              {view.model.current.model ?? t("structuredRail.switch.agentDefault")}
              <span className={styles.why}>{view.model.reason ?? t("structuredRail.switch.notOffered")}</span>
            </span>
          )}
        </label>
        {view.model.supported && (levels.length > 0 || pick.effort !== DEFAULT) && (
          <label className={styles.field}>
            <span className={styles.label}>{t("structuredRail.switch.effort")}</span>
            <select
              aria-label={t("structuredRail.switch.effort")}
              data-testid="session-switch-effort"
              value={pick.effort}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, effort: e.target.value });
              }}
            >
              <option value={DEFAULT}>{t("structuredRail.switch.effortDefault")}</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
              {pick.effort !== DEFAULT && !levels.includes(pick.effort) && (
                <option value={pick.effort}>
                  {t("structuredRail.switch.effortNotOffered", { effort: pick.effort })}
                </option>
              )}
            </select>
          </label>
        )}
        {list && list.status !== "ok" && view.model.supported && (
          <p className={styles.note} data-testid="session-switch-models-unavailable">
            {t("structuredRail.switch.modelsUnavailable", {
              reason: list.reason ?? (listFailed ? said(t, listFailed) : t("structuredRail.switch.noModels")),
            })}
          </p>
        )}
      </div>
      {busy ? (
        <p className={styles.note} role="status" data-testid="session-switch-busy">
          {t("structuredRail.switch.busy", { busy })}
        </p>
      ) : (
        <p className={styles.note}>
          {t("structuredRail.switch.takesEffect")}
        </p>
      )}
      {refused && (
        <p className={styles.error} role="alert" data-testid="session-switch-refused">
          {said(t, refused)}
        </p>
      )}
      {done && !changed && (
        <p className={styles.done} role="status" data-testid="session-switch-done">
          {said(t, done)}
        </p>
      )}
      {confirming && changed && !busy ? (
        <div
          className={styles.confirm}
          role="group"
          aria-label={t("structuredRail.switch.confirmLabel")}
          data-testid="session-switch-confirm"
        >
          <p>
            {rich(
              t("structuredRail.switch.confirm", protect({
                target: [
                  accountChanged && chosen ? said(t, accountWords(chosen, agent)) : null,
                  pick.model === DEFAULT ? t("structuredRail.switch.agentDefaultModel") : pick.model,
                  pick.effort !== DEFAULT ? pick.effort : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
              })),
              [(x) => <strong>{x}</strong>],
            )}
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={button.primary}
              onClick={() => void apply()}
              disabled={saving}
              data-testid="session-switch-apply"
            >
              {saving ? t("structuredRail.switch.switching") : t("structuredRail.switch.switchNow")}
            </button>
            <button type="button" className={button.ghost} onClick={() => setConfirming(false)} disabled={saving}>
              {t("structuredRail.switch.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={`${button.ghost} ${styles.switch}`}
          disabled={disabled || !changed || !!blocked || waitingList}
          title={blocked ?? (changed ? undefined : t("structuredRail.switch.pickFirst"))}
          onClick={() => {
            setRefused(null);
            setConfirming(true);
          }}
          data-testid="session-switch-start"
        >
          {t("structuredRail.switch.start")}
        </button>
      )}
    </section>
  );
}
