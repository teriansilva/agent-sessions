/** Settings → AI → HQ connectors (#1746 P1b): add a connector from the bundled catalog, give it
 *  its address and token, test it, and switch reading on.
 *
 *  **The server owns every state.** Each card renders the instance exactly as `/api/connectors`
 *  last answered it and re-reads after every action, so the page never shows a switch the store
 *  would refuse: reading can only be turned on for a `ready` connector, and any edit to the
 *  address or token makes it untested again on the server, which this page then shows.
 *
 *  **The token is write-only**, like the AI endpoint's key: it is never prefilled, the instance
 *  carries `token_set` only, and the field is cleared after a save only if it still holds what was
 *  sent. A forge connector's token also serves mission checks (#2534, `ForgeSettings.tsx` shows
 *  which); they read through `connector_http` like HQ, so it never leaves the server either.
 *
 *  **A new address needs the token again.** A stored token is only ever sent to the address it was
 *  saved for (`connectors/store.py`, enforced inside the store's lock). The page asks for it up
 *  front instead of letting the save be refused. */
import { useCallback, useEffect, useRef, useState } from "react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  failedNow,
  readsLabel,
  statusLine,
  testFailureSaid,
  type ConnectorCatalog,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorTestResult,
} from "../lib/connectors";

import { ConnectorFolders } from "./ConnectorFolders";
import { ConnectorHqInbound } from "./ConnectorHqInbound";
import { ConnectorHqRooms } from "./ConnectorHqRooms";
import { ConnectorNotify } from "./ConnectorNotify";
import { ConnectorNotifyOverview } from "./ConnectorNotifyOverview";
import { ConnectorSignIn, EncryptionLine } from "./ConnectorSignIn";
import { ConnectorRecipients } from "./ConnectorRecipients";
import { ConnectorCollections } from "./ConnectorCollections";
import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

/** The connection test reads the first page of the forge's repository search, which holds at most
 *  this many (`connectors/adapters/forgejo.py` `SEARCH_LIMIT`). A full page means "at least". */
const REPO_PAGE = 20;

/** The publisher a bundled connector names: the team that ships it, data rather than this
 *  instance's (possibly renamed) product name. */
const BATTLELAB_PUBLISHER = "BattleLab";

/** The address field's example, per transport: data, the same in every language. */
const ORIGIN_EXAMPLE = {
  smtp: "smtps://mail.example.com",
  imap: "imaps://mail.example.com",
  forge: "https://git.example.com",
};

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

export function ConnectorsSettings() {
  const t = useT();
  const [data, setData] = useState<ConnectorCatalog | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [addError, setAddError] = useState<Said | null>(null);
  /** The card just added, whose address field takes focus once it renders. */
  const [fresh, setFresh] = useState<string | null>(null);

  /** Which read is the latest. Reads overlap (one card's refresh while another card acts), and
   *  replies can arrive out of order: only the newest read may install its answer, so an older
   *  snapshot can never put back a state the store has since left — say, "reading is off" while
   *  HQ is reading (Hermes on #1828). */
  const latestRead = useRef(0);
  const reload = useCallback(() => {
    const seq = ++latestRead.current;
    return api
      .connectors()
      .then((r) => {
        if (seq !== latestRead.current) return;
        setData(r);
        setLoadError(null);
      })
      .catch((e: unknown) => {
        if (seq === latestRead.current)
          setLoadError(message(e, keep("connectors.page.loadFailed")));
      });
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const add = async (m: ConnectorManifest) => {
    setAdding(m.id);
    setAddError(null);
    try {
      const inst = await api.addConnector(m.id);
      setFresh(inst.id);
    } catch (e) {
      setAddError(message(e, keep("connectors.page.addFailed", { label: m.label })));
    } finally {
      setAdding(null);
      await reload();
    }
  };

  const manifests = new Map((data?.catalog ?? []).map((m) => [m.id, m]));
  const instances = data?.instances ?? [];
  return (
    <section
      className={settings.section}
      aria-labelledby="connectors-h"
      data-testid="connectors-settings"
    >
      <h2 id="connectors-h">{t("connectors.page.title")}</h2>
      <p className={settings.hint}>
        {rich(t("connectors.page.intro"), [(s) => <b>{s}</b>, (s) => <b>{s}</b>])}
      </p>
      {loadError && (
        <p className={settings.err} role="alert">
          {said(t, loadError)}
        </p>
      )}

      {data && (
        <ConnectorNotifyOverview
          instances={instances}
          manifests={manifests}
          // Every card's form is already on the page: Change moves focus to that connection's
          // Notifications heading, and the browser scrolls it into view (no animation).
          onChange={(iid) => document.getElementById(`${iid}-notify-h`)?.focus()}
        />
      )}

      <h3 className={settings.subhead}>{t("connectors.page.yours")}</h3>
      {data && instances.length === 0 && (
        <p className={settings.hint} data-testid="connectors-empty">
          {t("connectors.page.empty")}
        </p>
      )}
      {instances.length > 0 && (
        <ul className={styles.list}>
          {instances.map((inst) => (
            <ConnectorCard
              key={inst.id}
              inst={inst}
              manifest={manifests.get(inst.manifest_id)}
              disclosure={data?.disclosure ?? ""}
              focusOnMount={fresh === inst.id}
              onChanged={reload}
            />
          ))}
        </ul>
      )}

      <h3 className={settings.subhead}>{t("connectors.page.add")}</h3>
      {addError && (
        <p className={settings.err} role="alert">
          {said(t, addError)}
        </p>
      )}
      <ul className={styles.catalog} data-testid="connectors-catalog">
        {(data?.catalog ?? []).map((m) => (
          <li key={m.id} className={styles.entry}>
            <div className={styles.entryText}>
              <b className={styles.name}>{m.label}</b>
              <span className={styles.meta}>
                {m.capabilities.read.length
                  ? t("connectors.catalog.byReads", {
                      publisher: m.publisher === "battlelab" ? BATTLELAB_PUBLISHER : m.publisher,
                      reads: readsLabel(m.capabilities.read),
                    })
                  : t("connectors.catalog.byProposes", {
                      publisher: m.publisher === "battlelab" ? BATTLELAB_PUBLISHER : m.publisher,
                    })}
              </span>
            </div>
            <button
              type="button"
              className={settings.secBtnGhost}
              disabled={adding !== null}
              onClick={() => void add(m)}
            >
              {adding === m.id
                ? t("connectors.catalog.adding")
                : t("connectors.catalog.addOne", { label: m.label })}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Busy = null | "save" | "test" | "read" | "remove";

/** What a passing test found: who it signed in as (or that the token was taken) and how many
 *  items (a storage connector) or repositories it sees. */
function testedLine(
  t: (id: string, values?: Record<string, unknown>) => string,
  login: boolean,
  storage: boolean,
  values: Record<string, unknown>,
  mail = false,
  calendar = false,
): string {
  if (calendar) return t("connectors.card.testedCalendar", values);
  if (mail) return t("connectors.card.testedMail", values);
  if (login)
    return storage
      ? t("connectors.card.testedLoginFiles", values)
      : t("connectors.card.testedLoginRepos", values);
  return storage
    ? t("connectors.card.testedTokenFiles", values)
    : t("connectors.card.testedTokenRepos", values);
}

/** One connector's card: its address, token, test and switches. Exported for the setup wizard's
 *  Connect HQ step (#1880), which shows this very card inline rather than a second form; there
 *  `onClose` adds a Close button that folds the card back into its tile. Settings passes none. */
export function ConnectorCard({
  inst,
  manifest,
  disclosure,
  focusOnMount,
  onChanged,
  onClose,
}: {
  inst: ConnectorInstance;
  manifest: ConnectorManifest | undefined;
  disclosure: string;
  focusOnMount: boolean;
  onChanged: () => Promise<void>;
  onClose?: () => void;
}) {
  const t = useT();
  const product = useBrand().name;
  const label = manifest?.label ?? inst.manifest_id;
  const fixed = !!manifest?.fixed_origin;
  /** A `basic` connector (#1829) signs in with an account name and an app password. */
  const basic = manifest?.auth.kind === "basic";
  const [account, setAccount] = useState(inst.account ?? "");
  const [baseAccount, setBaseAccount] = useState(inst.account ?? "");
  if ((inst.account ?? "") !== baseAccount) {
    setBaseAccount(inst.account ?? "");
    if (account === baseAccount) setAccount(inst.account ?? "");
  }
  const [origin, setOrigin] = useState(inst.origin);
  /** The server's address the draft was last taken from. A reload that moves it adopts the new
   *  value only while the draft is untouched: a stored change never overwrites typing. */
  const [base, setBase] = useState(inst.origin);
  if (inst.origin !== base) {
    setBase(inst.origin);
    if (origin === base) setOrigin(inst.origin);
  }
  const [token, setToken] = useState("");
  /** The live field, for a save that resolves after more typing (#897). */
  const tokenRef = useRef("");
  const [editingToken, setEditingToken] = useState(!inst.token_set);
  /** A Matrix bot is signed in here (#3016) unless the Commander would rather paste a token. */
  const matrix = manifest?.adapter === "matrix-cs";
  const [byToken, setByToken] = useState(!matrix);
  const signing = editingToken && !byToken;
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<Said | null>(null);
  /** A failed test's own words, for the generation it tested. The stored `last_test` keeps only a
   *  code; the reply's `detail` names the host and status, so it is shown while still current. */
  const [failure, setFailure] = useState<{
    generation: number;
    text: Said;
  } | null>(null);
  const [notice, setNotice] = useState<Said | null>(null);
  /** The last passing test's warning (a token wider than reading needs), for its generation. */
  const [warning, setWarning] = useState<{
    generation: number;
    text: string;
  } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  /** The switch's requested position while the server is asked, so it moves when tapped. It falls
   *  back to the server's answer once the re-read lands, whichever way that went. */
  const [pendingRead, setPendingRead] = useState<boolean | null>(null);
  const originRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusOnMount) originRef.current?.focus();
  }, [focusOnMount]);

  const ids = {
    origin: `${inst.id}-origin`,
    account: `${inst.id}-account`,
    token: `${inst.id}-token`,
    read: `${inst.id}-read`,
    head: `${inst.id}-h`,
  };
  const draftOrigin = origin.trim();
  const typedToken = editingToken && token.trim() !== "" ? token : null;
  const originDirty = !fixed && draftOrigin !== inst.origin;
  const draftAccount = account.trim();
  const accountDirty = basic && draftAccount !== (inst.account ?? "");
  const dirty = originDirty || accountDirty || typedToken !== null;
  /** The stored secret stays bound to the stored address (and account): a move brings a new one. */
  const needsTokenAgain =
    (originDirty || accountDirty) && inst.token_set && typedToken === null;
  const missing = !draftOrigin
    ? "address"
    : basic && !draftAccount
      ? "account"
      : !inst.token_set && typedToken === null
        ? "token"
        : null;
  const canSave = busy === null && dirty && !needsTokenAgain && !missing;
  const canTest =
    busy === null && !dirty && inst.origin !== "" && inst.token_set;

  const run = async (what: Busy, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, keep("connectors.common.failed")));
    } finally {
      // Busy until the refresh has landed: the controls stay locked while the page still shows
      // the state from before this action.
      await onChanged();
      setBusy(null);
    }
  };

  const settle = (r: ConnectorTestResult) => {
    if (r.status === "failed")
      setFailure({
        generation: r.generation,
        text: testFailureSaid(r.code, r.detail),
      });
    else setFailure(null);
    setWarning(
      r.status === "ok" && r.warning
        ? { generation: r.generation, text: r.warning }
        : null,
    );
    if (r.status === "stale")
      setNotice(keep("connectors.card.stale"));
  };

  const test = async () => settle(await api.testConnector(inst.id));

  const signIn = (user: string, password: string) =>
    run("save", async () => {
      settle(await api.signInConnector(inst.id, draftOrigin, user, password));
      setEditingToken(false);
    });

  const saveAndTest = () =>
    run("save", async () => {
      const body: { origin?: string; token?: string; account?: string } = {};
      if (!fixed) body.origin = draftOrigin;
      if (basic) body.account = draftAccount;
      if (typedToken !== null) body.token = typedToken;
      await api.updateConnector(inst.id, body);
      if (typedToken !== null && tokenRef.current === typedToken) {
        tokenRef.current = "";
        setToken("");
        setEditingToken(false);
      }
      setBusy("test");
      await test();
    });

  const shown = statusLine(inst, manifest?.category);
  const failedText =
    failure && failure.generation === inst.generation
      ? said(t, failure.text)
      : failedNow(inst)
        ? said(t, testFailureSaid(inst.last_test?.code))
        : null;
  const ready = inst.status === "ready";
  /** A storage HQ also files into (#2875): one switch for both. */
  const files = manifest?.adapter === "nextcloud";
  const forge = manifest?.category === "versioning"; // HQ also writes there (#2998)
  const repos = inst.tested
    ? `${inst.tested.repos}${inst.tested.repos >= REPO_PAGE ? "+" : ""}`
    : "";

  return (
    <li
      className={styles.card}
      aria-labelledby={ids.head}
      data-testid="connector-card"
      data-status={inst.status}
    >
      <div className={styles.head}>
        <span className={`hud-led ${shown.tone}`} aria-hidden="true" />
        <div className={styles.headText}>
          <b id={ids.head} className={styles.name}>
            {label}
            {inst.origin && (
              <span className={styles.origin}>
                {" "}
                · {inst.origin.replace(/^https?:\/\//, "")}
              </span>
            )}
          </b>
          <span className={styles.status} data-testid="connector-status">
            {shown.text}
          </span>
        </div>
      </div>

      {error && (
        <p className={settings.err} role="alert">
          {said(t, error)}
        </p>
      )}
      {notice && (
        <p className={settings.hint} role="status">
          {said(t, notice)}
        </p>
      )}

      {inst.status === "unavailable" ? (
        <p className={settings.hint}>
          {t("connectors.card.unavailable", { product, label })}
        </p>
      ) : (
        <>
          <div className={settings.aiField}>
            <label className={settings.aiFieldLabel} htmlFor={ids.origin}>
              {t("connectors.card.address")}
            </label>
            <input
              id={ids.origin}
              ref={originRef}
              className={settings.aiInput}
              type="url"
              inputMode="url"
              spellCheck={false}
              autoComplete="off"
              placeholder={
                manifest?.adapter === "smtp" || manifest?.adapter === "imap"
                  ? ORIGIN_EXAMPLE[manifest.adapter]
                  : ORIGIN_EXAMPLE.forge
              }
              value={fixed ? (manifest?.fixed_origin ?? "") : origin}
              disabled={fixed}
              onChange={(e) => setOrigin(e.target.value)}
            />
          </div>

          {basic && (
            <div className={settings.aiField}>
              <label className={settings.aiFieldLabel} htmlFor={ids.account}>
                {t("connectors.card.account")}
              </label>
              <input
                id={ids.account}
                className={settings.aiInput}
                spellCheck={false}
                autoComplete="off"
                autoCapitalize="off"
                placeholder={t("connectors.card.accountPlaceholder")}
                value={account}
                onChange={(e) => setAccount(e.target.value)}
              />
            </div>
          )}

          <div className={settings.aiField}>
            <label
              className={settings.aiFieldLabel}
              {...(editingToken && byToken ? { htmlFor: ids.token } : {})}
            >
              {basic
                ? t("connectors.card.appPassword")
                : byToken
                  ? t("connectors.card.accessToken")
                  : t("connectors.signIn.label")}
              {inst.token_set && (
                <span className={settings.aiKeyBadge}>{t("connectors.card.saved")}</span>
              )}
            </label>
            {signing && (
              <ConnectorSignIn
                origin={draftOrigin}
                busy={busy === null ? null : busy === "save" ? "save" : "other"}
                onSignIn={signIn}
                onToken={() => setByToken(true)}
              />
            )}
            {!signing && <div className={settings.aiKeyRow}>
              {editingToken ? (
                <input
                  id={ids.token}
                  className={settings.aiInput}
                  type="password"
                  autoComplete="new-password"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  value={token}
                  onChange={(e) => {
                    tokenRef.current = e.target.value;
                    setToken(e.target.value);
                  }}
                />
              ) : (
                <button
                  type="button"
                  className={settings.secBtnGhost}
                  onClick={() => setEditingToken(true)}
                >
                  {basic
                    ? t("connectors.card.replacePassword")
                    : byToken
                      ? t("connectors.card.replaceToken")
                      : inst.encryption === "foreign_keys" || inst.encryption === "no_device"
                        ? t("connectors.signIn.first")
                        : t("connectors.signIn.again")}
                </button>
              )}
              {editingToken && matrix && (
                <button
                  type="button"
                  className={settings.secBtnGhost}
                  onClick={() => {
                    tokenRef.current = "";
                    setToken("");
                    setByToken(false);
                  }}
                >
                  {t("connectors.signIn.useSignIn")}
                </button>
              )}
            </div>}
            {editingToken && (
              <p className={settings.hint}>
                {manifest?.setup ?? t("connectors.card.setupFallback")}
                {manifest && !signing && manifest.auth.scopes.length > 0 && (
                  <>
                    {" "}
                    {rich(
                      t(
                        "connectors.card.scopes",
                        protect({ scopes: manifest.auth.scopes.join(", ") }),
                      ),
                      [(s) => <code>{s}</code>],
                    )}
                  </>
                )}
              </p>
            )}
            {needsTokenAgain && !signing && (
              <p
                className={`${settings.callout} ${settings.calloutWarn}`}
                role="note"
              >
                {accountDirty && !originDirty
                  ? t("connectors.card.accountAgain", { account: inst.account })
                  : basic
                    ? t("connectors.card.addressAgainPassword", { origin: inst.origin })
                    : t("connectors.card.addressAgainToken", { origin: inst.origin })}
              </p>
            )}
          </div>

          {!signing && <div className={styles.actions}>
            {dirty || !inst.token_set || !inst.origin ? (
              <button
                type="button"
                className={settings.secBtn}
                disabled={!canSave}
                onClick={() => void saveAndTest()}
              >
                {busy === "save"
                  ? t("connectors.common.saving")
                  : busy === "test"
                    ? t("connectors.card.testing")
                    : t("connectors.card.saveAndTest")}
              </button>
            ) : (
              <button
                type="button"
                className={ready ? settings.secBtnGhost : settings.secBtn}
                disabled={!canTest}
                onClick={() => void run("test", test)}
              >
                {busy === "test"
                  ? t("connectors.card.testing")
                  : ready
                    ? t("connectors.card.testAgain")
                    : t("connectors.card.test")}
              </button>
            )}
          </div>}

          {failedText && (
            <p
              className={settings.err}
              role="alert"
              data-testid="connector-test-failed"
            >
              {failedText}
            </p>
          )}
          {ready && warning && warning.generation === inst.generation && (
            <p
              className={`${settings.callout} ${settings.calloutWarn}`}
              role="note"
              data-testid="connector-test-warning"
            >
              {warning.text}
            </p>
          )}

          {ready && inst.tested && manifest?.category === "messenger" && (
            <p className={settings.ok} data-testid="connector-tested">
              {rich(
                t("connectors.card.signedIn", protect({ login: inst.tested.login })),
                [(s) => <b>{s}</b>],
              )}
            </p>
          )}
          {ready && <EncryptionLine state={inst.encryption} />}
          {ready && inst.tested && manifest?.category !== "messenger" && (
            <p className={settings.ok} data-testid="connector-tested">
              {rich(
                testedLine(
                  t,
                  !!inst.tested.login,
                  manifest?.category === "storage",
                  // A mailbox counts every folder (#2869); the others stop at one page.
                  protect({
                    login: inst.tested.login,
                    repos: ["mail", "calendar"].includes(manifest?.category ?? "")
                      ? inst.tested.repos
                      : repos,
                    count: inst.tested.repos,
                  }),
                  manifest?.category === "mail",
                  manifest?.category === "calendar",
                ),
                [(s) => <b>{s}</b>],
              )}
            </p>
          )}

          {(manifest?.capabilities.send?.length ?? 0) > 0 && (
            <ConnectorRecipients
              inst={inst}
              busy={busy !== null}
              onChanged={onChanged}
              matrix={manifest?.adapter === "matrix-cs"}
              email={manifest?.adapter === "smtp"}
            />
          )}
          {(manifest?.capabilities.send?.length ?? 0) > 0 && inst.notify && (
            <ConnectorNotify
              // The server's answer is the form's state: it remounts when the route's switch,
              // audience or source limit changes (a saved limit comes back with the server's
              // names, and says which sources no longer exist).
              key={`${inst.id}:${inst.generation}:${inst.notify.enabled}:${inst.notify.audience ?? "private"}:${(inst.notify.only ?? []).map((e) => `${e.kind}-${e.id}-${e.gone ? "g" : e.unknown ? "u" : ""}`).join(",")}`}
              inst={inst}
              adapter={manifest?.adapter ?? ""}
              connector={manifest?.label ?? t("connectors.card.theService")}
              busy={busy !== null}
              onChanged={onChanged}
            />
          )}
          {(manifest?.adapter === "telegram-bot" || manifest?.adapter === "matrix-cs") &&
            inst.notify && (
            <ConnectorHqInbound
              key={`${inst.id}:${inst.generation}:${inst.notify.enabled}:${inst.notify.destination}`}
              inst={inst}
              busy={busy !== null}
            />
          )}
          {ready && manifest?.adapter === "matrix-cs" && (
            <ConnectorHqRooms
              key={`rooms:${inst.id}:${inst.generation}`}
              inst={inst}
              busy={busy !== null}
            />
          )}

          {ready && inst.folders && (
            <ConnectorFolders inst={inst} busy={busy !== null} onChanged={onChanged} />
          )}
          {ready && inst.collections && (
            <ConnectorCollections inst={inst} busy={busy !== null} onChanged={onChanged} />
          )}

          {(manifest?.capabilities.read.length ?? 1) > 0 && (
            <div className={styles.read}>
              <label className={settings.aiToggle} htmlFor={ids.read}>
                <input
                  id={ids.read}
                  type="checkbox"
                  checked={pendingRead ?? inst.enabled.read}
                  disabled={busy !== null || (!ready && !inst.enabled.read)}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setPendingRead(on);
                    void run("read", async () => {
                      await api.setConnectorRead(inst.id, on);
                    }).finally(() => setPendingRead(null));
                  }}
                />
                <span>
                  {t(
                    files
                      ? "connectors.card.fileToggle"
                      : forge
                        ? "connectors.card.writeToggle"
                        : "connectors.card.readToggle",
                  )}
                </span>
              </label>
              {!ready && (
                <p className={settings.hint}>{t("connectors.card.readNeedsTest")}</p>
              )}
              {ready && files && (
                <p className={settings.hint}>
                  {t("connectors.card.fileWhat", protect({ account: inst.account ?? "" }))}
                </p>
              )}
              {ready && disclosure && (
                <p
                  className={settings.aiEgress}
                  data-testid="connector-disclosure"
                >
                  {disclosure}
                </p>
              )}
            </div>
          )}
        </>
      )}

      <div className={styles.foot}>
        {confirmRemove ? (
          <div
            className={settings.confirmRow}
            role="group"
            aria-label={t("connectors.card.confirmRemoveAria", { label })}
          >
            <span className={settings.confirmText}>{t("connectors.card.confirmRemove")}</span>
            <button
              type="button"
              className={settings.danger}
              disabled={busy !== null}
              onClick={() =>
                void run("remove", async () => {
                  await api.removeConnector(inst.id);
                })
              }
            >
              {busy === "remove"
                ? t("connectors.card.removing")
                : t("connectors.card.removeConnector")}
            </button>
            <button
              type="button"
              className={settings.secBtnGhost}
              onClick={() => setConfirmRemove(false)}
            >
              {t("connectors.card.keep")}
            </button>
          </div>
        ) : (
          <>
            {onClose && (
              <button
                type="button"
                className={settings.secBtnGhost}
                onClick={onClose}
              >
                {t("connectors.card.close")}
              </button>
            )}
            <button
              type="button"
              className={settings.secBtnGhost}
              disabled={busy !== null}
              onClick={() => setConfirmRemove(true)}
            >
              {t("connectors.common.remove")}
            </button>
          </>
        )}
      </div>
    </li>
  );
}
