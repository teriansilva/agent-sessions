import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useBrand } from "../../app/brand";
import { api, ApiError, type AgentAccount, type AgentAccountPool } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { SignInTerminal } from "../plugins/SignInTerminal";
import { accountSignIn } from "./accountSignIn";
import { UsageWindows } from "./UsageWindows";
import type { AgentUsageRow } from "../../types/api";
import button from "../ui/actionButton.module.css";
import p from "../plugins/PluginSetup.module.css";
import s from "./AgentAccounts.module.css";

/** Settings → Agents → agent → Accounts (#1820 P1b).
 *
 *  Several logins of one agent. Each lives in a home only the vendor's CLI writes; BattleLab keeps
 *  a label and asks the CLI whether it is signed in. For an agent whose sign-in mints a long-lived
 *  token (#2515, Claude), BattleLab keeps that token encrypted. A NEW session starts on the account
 *  picked here and keeps it; a running or older session never changes account from this page.
 *  There is no "default login" choice (#2499), and with nothing picked new sessions refuse. The
 *  login the CLI already has is a card: "Add as account" adds an account and opens BattleLab's own
 *  sign-in for it, which mints a credential of its own (#2515), so nothing moves and nothing has to
 *  stop. Only an unfinished adoption from before is still finished here (#2499's journal).
 *
 *  Renders nothing for an agent the server does not list (its manifest names no account kind), so
 *  the section appears only once an agent is proven to hold several logins. */
const DEFAULT = "default";

type Signed = boolean | null | "checking";

function message(e: unknown): Said {
  return e instanceof ApiError || e instanceof Error ? e.message : keep("agents.accounts.failed");
}

export function AgentAccounts({
  engine,
  label,
  usage,
  threshold = 90,
  onChanged,
}: {
  engine: string;
  label: string;
  /** Every account's usage row (#2331), from `/api/agents/usage`'s `accounts`. */
  usage?: AgentUsageRow[];
  threshold?: number;
  /** The pool changed (a pick, a removal, a rename, an add, an adoption): re-read usage, because
   *  the agent's row may now be another account's (Hermes on #2340) and the labels it shows may
   *  have changed. */
  onChanged?: () => void;
}) {
  const t = useT();
  const [pool, setPool] = useState<AgentAccountPool | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [signed, setSigned] = useState<Record<string, Signed>>({});
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  // The identity an account added from the own-login card should sign in as: shown in its sign-in.
  const [signInAs, setSignInAs] = useState<Record<string, string>>({});
  const [adopted, setAdopted] = useState<{ label: string; signed: boolean | null } | null>(null);

  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let alive = true;
    api
      .agentAccounts()
      .then((r) => alive && setPool(r.agents?.find((a) => a.engine === engine) ?? null))
      .catch(() => alive && setPool(null));
    return () => {
      alive = false;
    };
  }, [engine, nonce]);

  const check = useCallback(
    async (id: string) => {
      setSigned((m) => ({ ...m, [id]: "checking" }));
      try {
        const r = await api.agentAccountStatus(engine, id);
        setSigned((m) => ({ ...m, [id]: r.signed_in }));
      } catch {
        setSigned((m) => ({ ...m, [id]: null }));
      }
    },
    [engine],
  );

  const choose = async (account: string) => {
    setPicking(account);
    setBusy(true);
    setError(null);
    try {
      setPool(await api.setAgentAccountForNew(engine, account)); // the saved pool, as stored
      onChanged?.();
    } catch (e) {
      setError(message(e)); // the stored choice shows again below
    } finally {
      setPicking(null);
      setBusy(false);
    }
  };

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setNonce((n) => n + 1);
      onChanged?.();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  if (!pool) return null;
  const usageOf = (id: string) => usage?.find((r) => r.account?.id === id);
  const emailOf = (id: string) => usageOf(id)?.account?.email ?? null;
  // The click shows at once; a refused save puts the stored choice back (`choose`). There is no
  // "default" pick (#2499): with nothing picked, no radio is checked and new sessions refuse.
  const pick = picking ?? pool.new_sessions ?? null;
  const max = pool.max_accounts ?? 5;
  const full = pool.accounts.length >= max;
  const empty = pool.accounts.length === 0;
  // The login the CLI already has, while it is not bound to an account: `adopt.available` says it
  // is signed in, not adopted and the pool has room. Shown as a card, never as a pick option.
  const ownLogin = !!pool.adopt?.available && !pool.adopting && !pool.legacy;
  const ownEmail = emailOf(DEFAULT);
  // An account that already reports the same identity: the card then offers no second one.
  const twin = ownEmail
    ? pool.accounts.find((a) => emailOf(a.id)?.toLowerCase() === ownEmail.toLowerCase())
    : undefined;
  // One added from the card on this page whose sign-in is still settling: open here, or ended
  // signed in while usage has not yet said who it is. Then the card offers no second add. It
  // retires once usage reports an identity (the same one: `twin`; another: the add is offered
  // again) or the attempt ended without a login (closed, cancelled, failed). Hermes on #2581.
  const settling = (id: string) =>
    signingIn === id || signed[id] === true || signed[id] === "checking";
  const pending = twin
    ? undefined
    : pool.accounts.find((a) => a.id in signInAs && !emailOf(a.id) && settling(a.id));
  const add = (name: string, as: string | null = null) =>
    run(async () => {
      const added = await api.addAgentAccount(engine, name);
      if (as) setSignInAs((m) => ({ ...m, [added.id]: as }));
      setSigningIn(added.id); // the next step is always the vendor's sign-in
    });
  // Only an adoption that did not finish (#2499's journal) is run from here: Finish adopting.
  const finish = async (name: string) => {
    setBusy(true);
    setError(null);
    setAdopted(null);
    try {
      const r = await api.adoptAgentAccount(engine, name);
      setPool(r);
      setAdopted({ label: r.adopted.label, signed: r.signed_in });
      onChanged?.();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={p.stack} data-testid="agent-accounts">
      <p className={s.lede}>{t("agents.accounts.lede", { label })}</p>
      {pool.error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {pool.error}
        </p>
      )}
      {error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {said(t, error)}
        </p>
      )}
      {adopted && (
        <p className={p.note} role="status" data-testid="adopted">
          {t("agents.accounts.adopted.as", { label: adopted.label })}{" "}
          {adopted.signed === true ? t("agents.accounts.adopted.signed") : t("agents.accounts.adopted.unconfirmed")}
        </p>
      )}

      {pool.adopting && (
        <div className={s.card} data-testid="adopt-unfinished">
          <span className={s.name}>{t("agents.accounts.unfinished.title", { label: pool.adopting.label })}</span>
          <p className={s.meta}>{t("agents.accounts.unfinished.body", { agent: label })}</p>
          <div className={s.actions}>
            <button
              className={button.primary}
              type="button"
              disabled={busy}
              onClick={() => void finish(pool.adopting!.label)}
            >
              {t("agents.accounts.unfinished.finish")}
            </button>
          </div>
        </div>
      )}

      {empty ? (
        <div className={s.card} data-testid="accounts-empty">
          <span className={s.name}>{t("agents.accounts.empty.title", { label })}</span>
          <p className={s.meta}>
            {t("agents.accounts.empty.refused", { label })}{" "}
            {ownLogin ? t("agents.accounts.empty.addOwn", { label }) : t("agents.accounts.empty.add")}
          </p>
          {/* With the own-login card below, its "Add as account" is the one primary action. */}
          {!ownLogin && (
            <div className={s.actions}>
              <button
                className={button.primary}
                type="button"
                disabled={busy || full}
                onClick={() => document.getElementById(`new-account-${engine}`)?.focus()}
              >
                {t("agents.accounts.add.button")}
              </button>
            </div>
          )}
        </div>
      ) : (
        <fieldset className={s.pick} disabled={busy}>
          <legend>{t("agents.accounts.pick.legend")}</legend>
          {pick === null && (
            <p className={`${p.note} ${p.error}`} role="alert" data-testid="no-pick">
              {t("agents.accounts.pick.none", { label })}
            </p>
          )}
          {pool.accounts.map((a) => (
            <label key={a.id} className={p.check}>
              <input
                type="radio"
                name={`new-${engine}`}
                checked={pick === a.id}
                disabled={(a.problems?.length ?? 0) > 0}
                onChange={() => void choose(a.id)}
              />
              <span>
                {a.label}
                {emailOf(a.id) && emailOf(a.id) !== a.label ? (
                  <span className={s.email}> · {emailOf(a.id)}</span>
                ) : null}
              </span>
            </label>
          ))}
        </fieldset>
      )}

      {!empty && (
        <ul className={s.list} aria-label={t("agents.accounts.list", { label })}>
          {pool.accounts.map((a) => (
            <AccountRow
              key={a.id}
              engine={engine}
              agentLabel={label}
              tokenSignin={!!pool.token_signin}
              account={a}
              usage={usageOf(a.id)}
              threshold={threshold}
              signed={signed[a.id]}
              busy={busy}
              signingIn={signingIn === a.id}
              signInAs={signInAs[a.id] ?? null}
              onCheck={() => void check(a.id)}
              onSignIn={() => setSigningIn(a.id)}
              onSignInEnded={() => {
                void check(a.id);
                setNonce((n) => n + 1);
                onChanged?.(); // a login may now be stored: re-read usage, so its identity shows
              }}
              onCloseSignIn={() => setSigningIn(null)}
              onRename={(next) => run(() => api.renameAgentAccount(engine, a.id, next))}
              onRemove={() => run(() => api.removeAgentAccount(engine, a.id))}
            />
          ))}
        </ul>
      )}

      {ownLogin && (
        <OwnLoginCard
          engine={engine}
          label={label}
          email={ownEmail}
          usage={usageOf(DEFAULT)}
          threshold={threshold}
          twin={twin?.label ?? null}
          pending={pending ? { label: pending.label, open: signingIn === pending.id } : null}
          disabled={busy || full}
          onAdd={(name) => add(name, ownEmail)}
        />
      )}

      <AddAccount engine={engine} disabled={busy || full} full={full} max={max} onAdd={(name) => add(name)} />
    </div>
  );
}

/** The login the CLI already has, while no account holds it (#2499). It is no choice for a new
 *  session. "Add as account" adds an account (named after the login's email, editable) and opens
 *  BattleLab's own sign-in for it: that sign-in mints a long-lived credential of its own (#2515),
 *  so the plain CLI keeps its login, nothing moves and nothing has to stop. Sessions from before
 *  accounts stay on this login. */
function OwnLoginCard({
  engine,
  label,
  email,
  usage,
  threshold,
  twin,
  pending,
  disabled,
  onAdd,
}: {
  engine: string;
  label: string;
  email: string | null;
  usage?: AgentUsageRow;
  threshold: number;
  /** The account that already reports this login's email, if one does. */
  twin: string | null;
  /** The account just added from this card while its sign-in settles; `open`: its sign-in shows. */
  pending: { label: string; open: boolean } | null;
  disabled: boolean;
  onAdd: (label: string) => Promise<void>;
}) {
  const t = useT();
  const product = useBrand().name;
  const [name, setName] = useState<string | null>(null);
  const value = name ?? ((email ?? "").slice(0, 40) || t("agents.accounts.own.defaultName"));
  return (
    <div className={s.card} data-testid="own-login">
      <div className={s.who}>
        <span className={s.name}>{t("agents.accounts.own.title", { label })}</span>
        <span className={s.email}>
          {email ?? t("agents.accounts.own.signedIn", { label })}
          {usage?.plan ? ` · ${usage.plan}` : ""}
        </span>
        <span className={s.meta}>
          {rich(t("agents.accounts.own.body", protect({ engine, product })), [(x) => <code>{x}</code>])}
        </span>
        {twin ? (
          <span className={s.meta} data-testid="own-login-twin">
            {t("agents.accounts.own.twin", { label: twin })}
          </span>
        ) : pending ? (
          <span className={s.meta} data-testid="own-login-pending">
            {pending.open
              ? t("agents.accounts.own.pendingOpen", { label: pending.label })
              : t("agents.accounts.own.pendingSigned", { label: pending.label })}
          </span>
        ) : null}
      </div>
      {usage ? (
        <div className={s.usage}>
          <UsageWindows row={usage} threshold={threshold} compact />
        </div>
      ) : null}
      {twin || pending ? null : (
        <form
          className={s.confirm}
          aria-label={t("agents.accounts.own.formLabel", { label })}
          onSubmit={(e) => {
            e.preventDefault();
            void onAdd(value.trim());
          }}
        >
          <div className={p.row}>
            <label className={p.field}>
              <span>{t("agents.accounts.own.name")}</span>
              <input className={p.input} value={value} maxLength={40} onChange={(e) => setName(e.target.value)} />
            </label>
            <button className={button.primary} type="submit" disabled={disabled || !value.trim()}>
              {t("agents.accounts.own.add")}
            </button>
          </div>
          <p className={s.meta}>
            {email
              ? rich(t("agents.accounts.own.opensAs", protect({ email, engine })), [
                  (x) => <strong>{x}</strong>,
                  (x) => <code>{x}</code>,
                ])
              : rich(t("agents.accounts.own.opens", protect({ engine })), [(x) => <code>{x}</code>])}
          </p>
        </form>
      )}
    </div>
  );
}

function AccountRow({
  engine,
  agentLabel,
  tokenSignin,
  account,
  usage,
  threshold,
  signed,
  busy,
  signingIn,
  signInAs,
  onCheck,
  onSignIn,
  onSignInEnded,
  onCloseSignIn,
  onRename,
  onRemove,
}: {
  engine: string;
  agentLabel: string;
  tokenSignin: boolean;
  account: AgentAccount;
  usage?: AgentUsageRow;
  threshold: number;
  signed: Signed | undefined;
  busy: boolean;
  signingIn: boolean;
  /** The identity to sign in as, for an account added from the own-login card. */
  signInAs: string | null;
  onCheck: () => void;
  onSignIn: () => void;
  onSignInEnded: () => void;
  onCloseSignIn: () => void;
  onRename: (label: string) => Promise<void>;
  onRemove: () => Promise<void>;
}) {
  const t = useT();
  const product = useBrand().name;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(account.label);
  const [confirming, setConfirming] = useState(false);
  const problems = account.problems ?? [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await onRename(draft);
    setEditing(false);
  };

  return (
    <li className={s.row} data-testid={`account-${account.id}`}>
      <div className={s.who}>
        {editing ? (
          <form className={p.row} onSubmit={submit}>
            <label className={p.field}>
              <span>{t("agents.accounts.row.name")}</span>
              <input
                className={p.input}
                value={draft}
                maxLength={40}
                onChange={(e) => setDraft(e.target.value)}
                autoFocus
              />
            </label>
            <button className={button.primary} type="submit" disabled={busy || !draft.trim()}>
              {t("agents.accounts.row.save")}
            </button>
            <button
              className={button.ghost}
              type="button"
              onClick={() => {
                setDraft(account.label);
                setEditing(false);
              }}
            >
              {t("agents.accounts.row.cancel")}
            </button>
          </form>
        ) : (
          <span className={s.name}>{account.label}</span>
        )}
        {usage?.account?.email && usage.account.email !== account.label ? (
          <span className={s.email} data-testid="account-email">
            {usage.account.email}
            {usage.plan ? ` · ${usage.plan}` : ""}
          </span>
        ) : null}
        <SignedState signed={signed} broken={problems.length > 0} />
        {account.adopted && (
          <span className={s.meta}>{t("agents.accounts.row.adopted", { agent: agentLabel })}</span>
        )}
        {account.token && <span className={s.meta}>{t("agents.accounts.row.token", { product })}</span>}
        {problems.length > 0 && (
          <ul className={s.problems}>
            {problems.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
      </div>
      {!editing && (
        <div className={s.actions}>
          <button className={button.primary} type="button" disabled={busy || signingIn || problems.length > 0} onClick={onSignIn}>
            {t("agents.accounts.row.signIn")}
          </button>
          <button className={button.ghost} type="button" disabled={busy || signed === "checking" || problems.length > 0} onClick={onCheck}>
            {t("agents.accounts.row.check")}
          </button>
          <button className={button.ghost} type="button" disabled={busy} onClick={() => setEditing(true)}>
            {t("agents.accounts.row.rename")}
          </button>
          {confirming ? (
            <>
              <button className={`${button.ghost} ${s.danger}`} type="button" disabled={busy} onClick={() => void onRemove()}>
                {t("agents.accounts.row.forget")}
              </button>
              <button className={button.ghost} type="button" onClick={() => setConfirming(false)}>
                {t("agents.accounts.row.keep")}
              </button>
            </>
          ) : (
            <button className={button.ghost} type="button" disabled={busy || signingIn} onClick={() => setConfirming(true)}>
              {t("agents.common.remove")}
            </button>
          )}
        </div>
      )}
      {usage ? (
        <div className={s.usage}>
          <UsageWindows row={usage} threshold={threshold} compact />
        </div>
      ) : null}
      {confirming && (
        <p className={p.note} role="status">
          {t("agents.accounts.row.removeWarning")}
        </p>
      )}
      {signingIn && (
        <div className={s.signin}>
          <p className={s.meta}>
            {t("agents.accounts.signin.vendor")}{" "}
            {signInAs
              ? rich(t("agents.accounts.signin.as", protect({ who: signInAs, agent: agentLabel })), [
                  (x) => <strong>{x}</strong>,
                ])
              : t("agents.accounts.signin.choose", { agent: agentLabel })}{" "}
            {tokenSignin ? t("agents.accounts.signin.keptToken", { product }) : t("agents.accounts.signin.kept")}
          </p>
          <SignInTerminal target={accountSignIn(engine, account.id)} onEnded={onSignInEnded} />
          <div className={p.row}>
            <button className={button.ghost} type="button" onClick={onCloseSignIn}>
              {t("agents.accounts.signin.close")}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/** Whether a login is signed in, as its last Check answered. */
function SignedState({ signed, broken = false }: { signed: Signed | undefined; broken?: boolean }) {
  const t = useT();
  const state = broken
    ? { tone: s.down, text: t("agents.accounts.state.broken") }
    : signed === true
      ? { tone: s.up, text: t("agents.accounts.state.signedIn") }
      : signed === false
        ? { tone: s.down, text: t("agents.accounts.state.needsSignIn") }
        : signed === "checking"
          ? { tone: s.unknown, text: t("agents.accounts.state.checking") }
          : {
              tone: s.unknown,
              text: signed === null ? t("agents.accounts.state.checkFailed") : t("agents.accounts.state.notChecked"),
            };
  return (
    <span className={s.state} role="status">
      <i className={`${s.dot} ${state.tone}`} aria-hidden="true" />
      {state.text}
    </span>
  );
}

function AddAccount({
  engine,
  disabled,
  full,
  max,
  onAdd,
}: {
  engine: string;
  disabled: boolean;
  full: boolean;
  max: number;
  onAdd: (label: string) => Promise<void>;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const label = name.trim();
    if (!label) return;
    await onAdd(label);
    setName("");
  };
  return (
    <form className={p.row} onSubmit={submit} aria-label={t("agents.accounts.add.formLabel")}>
      <label className={p.field}>
        <span>{t("agents.accounts.add.name")}</span>
        <input
          id={`new-account-${engine}`}
          className={p.input}
          value={name}
          maxLength={40}
          placeholder={t("agents.accounts.add.placeholder")}
          onChange={(e) => setName(e.target.value)}
          disabled={full}
        />
      </label>
      <button className={button.primary} type="submit" disabled={disabled || !name.trim()}>
        {t("agents.accounts.add.button")}
      </button>
      {full && <p className={s.meta}>{t("agents.accounts.add.full", { max: String(max) })}</p>}
    </form>
  );
}
