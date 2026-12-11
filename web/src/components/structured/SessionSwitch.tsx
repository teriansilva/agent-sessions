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
import type { SessionSwitchView } from "../../types/api";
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

function accountText(a: { id: string; label: string; email: string | null }, agent: string) {
  if (a.id === DEFAULT) return `${agent}’s default login`;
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
  // The view as read for one session: another session's never shows while this one loads.
  const [loaded, setLoaded] = useState<{ key: string; view: SessionSwitchView | null; failed: string | null } | null>(
    null,
  );
  const view = loaded?.key === sessionKey ? loaded.view : null;
  const failed = loaded?.key === sessionKey ? loaded.failed : null;
  const setView = (v: SessionSwitchView) => setLoaded({ key: sessionKey, view: v, failed: null });
  const [pick, setPick] = useState<Pick | null>(null);
  // The model list of the picked account, when it is not the one the view was read for.
  const [listFor, setListFor] = useState<{ account: string; view: SessionSwitchView } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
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
          setLoaded({ key: sessionKey, view: null, failed: e instanceof Error && e.message ? e.message : "Unavailable" }),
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
                list: {
                  status: "unavailable",
                  models: [],
                  reason: e instanceof Error && e.message ? e.message : "it could not be asked",
                },
              },
            },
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
  const models = useMemo(() => (list?.status === "ok" ? list.models : []), [list]);
  const levels = useMemo(
    () => (pick && pick.model !== DEFAULT ? (models.find((m) => m.id === pick.model)?.efforts ?? []) : []),
    [models, pick],
  );

  if (failed) {
    return (
      <section aria-label="Run on" data-testid="session-switch">
        <Callsign as="h3" className={styles.head} title="Run on" />
        <p className={styles.note}>Account and model switching is unavailable: {failed}</p>
      </section>
    );
  }
  if (!view || !pick) {
    return (
      <section aria-label="Run on" data-testid="session-switch">
        <Callsign as="h3" className={styles.head} title="Run on" />
        <p className={styles.note}>Checking what this session can switch to…</p>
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
  const blocked = busy ?? (!changed ? null : !listed || !levelOk ? "pick a model this account offers" : null);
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
      const who = next.account.current ? accountText(next.account.current, agent) : null;
      const what = next.model.current.model ?? "the agent’s default model";
      setDone(`Switched${who ? ` to ${who}` : ""} · ${what}. Your next message runs on it, with this session’s history.`);
    } catch (e) {
      setRefused(e instanceof Error && e.message ? e.message : "The switch was refused.");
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
    <section aria-label="Run on" data-testid="session-switch">
      <Callsign as="h3" className={styles.head} title="Run on" value="account · model" />
      <div className={styles.fields}>
        <label className={styles.field}>
          <span className={styles.label}>Account</span>
          {view.account.supported ? (
            <select
              aria-label="Account"
              data-testid="session-switch-account"
              value={pick.account}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, account: e.target.value });
              }}
            >
              {!view.account.current && <option value="">(this session’s account was removed)</option>}
              {view.account.current?.id === DEFAULT && <option value={DEFAULT}>{`${agent}’s default login`}</option>}
              {view.account.options.map((a) => (
                <option key={a.id} value={a.id} disabled={!a.usable}>
                  {accountText(a, agent)}
                  {a.usable ? "" : ` — ${a.problem ?? "cannot be used"}`}
                </option>
              ))}
            </select>
          ) : (
            <span className={styles.fixed} data-testid="session-switch-account-fixed">
              {view.account.current ? accountText(view.account.current, agent) : `${agent}’s own login`}
              <span className={styles.why}>{view.account.reason ?? "Not offered for this client."}</span>
            </span>
          )}
        </label>
        <label className={styles.field}>
          <span className={styles.label}>
            Model
            {waitingList && <span className={styles.status}>asking this account…</span>}
          </span>
          {view.model.supported ? (
            <select
              aria-label="Model"
              data-testid="session-switch-model"
              value={pick.model}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, model: e.target.value, effort: DEFAULT });
              }}
            >
              <option value={DEFAULT}>default</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                </option>
              ))}
              {pick.model !== DEFAULT && !models.some((m) => m.id === pick.model) && (
                <option value={pick.model}>
                  {pick.model} {waitingList ? "(checking…)" : "(not offered on this account)"}
                </option>
              )}
            </select>
          ) : (
            <span className={styles.fixed} data-testid="session-switch-model-fixed">
              {view.model.current.model ?? "Agent default"}
              <span className={styles.why}>{view.model.reason ?? "Not offered for this client."}</span>
            </span>
          )}
        </label>
        {view.model.supported && (levels.length > 0 || pick.effort !== DEFAULT) && (
          <label className={styles.field}>
            <span className={styles.label}>Reasoning effort</span>
            <select
              aria-label="Reasoning effort"
              data-testid="session-switch-effort"
              value={pick.effort}
              disabled={disabled}
              onChange={(e) => {
                setDone(null);
                setPick({ ...pick, effort: e.target.value });
              }}
            >
              <option value={DEFAULT}>model’s default</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
              {pick.effort !== DEFAULT && !levels.includes(pick.effort) && (
                <option value={pick.effort}>{pick.effort} (not offered for this model)</option>
              )}
            </select>
          </label>
        )}
        {list && list.status !== "ok" && view.model.supported && (
          <p className={styles.note} data-testid="session-switch-models-unavailable">
            Models unavailable — {list.reason ?? "the agent listed no models"}. Only default can be picked.
          </p>
        )}
      </div>
      {busy ? (
        <p className={styles.note} role="status" data-testid="session-switch-busy">
          Can’t switch now: {busy}. Wait for it to finish, or Stop it.
        </p>
      ) : (
        <p className={styles.note}>
          Takes effect from the next message: the session restarts on the new choice and keeps its history.
        </p>
      )}
      {refused && (
        <p className={styles.error} role="alert" data-testid="session-switch-refused">
          {refused}
        </p>
      )}
      {done && !changed && (
        <p className={styles.done} role="status" data-testid="session-switch-done">
          {done}
        </p>
      )}
      {confirming && changed && !busy ? (
        <div className={styles.confirm} role="group" aria-label="Confirm the switch" data-testid="session-switch-confirm">
          <p>
            Switch this session to{" "}
            <strong>
              {accountChanged && chosen ? `${accountText(chosen, agent)} · ` : ""}
              {pick.model === DEFAULT ? "the agent’s default model" : pick.model}
              {pick.effort !== DEFAULT ? ` · ${pick.effort}` : ""}
            </strong>
            ? Nothing is running, so its worker stops now; your next message starts it again on the new
            choice, with this session’s history.
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={button.primary}
              onClick={() => void apply()}
              disabled={saving}
              data-testid="session-switch-apply"
            >
              {saving ? "Switching…" : "Switch now"}
            </button>
            <button type="button" className={button.ghost} onClick={() => setConfirming(false)} disabled={saving}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={`${button.ghost} ${styles.switch}`}
          disabled={disabled || !changed || !!blocked || waitingList}
          title={blocked ?? (changed ? undefined : "Pick another account or model first")}
          onClick={() => {
            setRefused(null);
            setConfirming(true);
          }}
          data-testid="session-switch-start"
        >
          Switch…
        </button>
      )}
    </section>
  );
}
