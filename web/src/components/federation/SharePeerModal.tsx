import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  PEER_DISCLOSURE,
  PEER_DISCLOSURE_DETAIL,
  TERMINAL_LIMIT_DETAIL,
  TERMINAL_LIMIT_LEAD,
  TERMINAL_LIMIT_UNPROTECTED,
  TERMINAL_LIMIT_WORD,
  TERMINAL_NOT_SHOWN,
  TERMINAL_VIEW_ONLY,
  grantEnds,
  grantFor,
  grantRowState,
  levelLabel,
  peerRowState,
  shareablePeers,
  shortDate,
  type FederationGrant,
  type FederationState,
  type ShareKind,
} from "../../lib/federation";
import {
  GRANT_BUSY,
  GRANT_LEVELS,
  LEVEL_EXPIRIES,
  LEVEL_PRESELECTED,
  LEVEL_TILES,
  MISSION_HELD_LINE,
  SEND_ACK,
  SUGGEST_LINE,
  ackKey,
  acknowledged,
  canShare,
  expiryFor,
  isGrantBusy,
  isHeldRefusal,
  sendEndsText,
  sendRiskText,
  shareRequest,
  type GrantLevel,
} from "../../lib/federationInput";
import {
  accessAsks,
  accessReviewHint,
  pendingAccess,
  type AccessRequest,
} from "../../lib/federationTogether";
import { nowSeconds } from "../../lib/shareFormat";
import { settingsPath } from "../../routes/settingsTabs";
import dlg from "../HudDialog.module.css";
import { Seg } from "../hud/Controls";
import { Led } from "../hud/Meters";
import { useFocusContainment } from "../pulse/useModalDrawer";
import btn from "../ui/actionButton.module.css";
import { PeerBadge } from "./PeerBadge";
import card from "./PeerSuggestions.module.css";
import { GuardrailsField } from "../shares/GuardrailsField";
import styles from "./SharePeer.module.css";
import together from "./Together.module.css";
import { useAnswerFence } from "./useAnswerFence";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** The one level a terminal is offered (#2060): its screen, to watch. */
const TERMINAL_LEVELS: readonly GrantLevel[] = ["view"];

/** What a refused write was, when it was the grant's fence being busy: retried by the operator. */
type Stuck = { what: "share" } | { what: "revoke"; grant: FederationGrant };

/** **Share with a peer…** (#2055, #2061): give ONE paired instance access to this API session
 *  (view, suggest or send) and see or end what is already shared. A sibling of
 *  `SharePubliclyModal`.
 *
 *  **View is what the dialog opens on, every time**, also for a session that already has a Send
 *  grant: Send is never preselected. **Send cannot be shared without the acknowledgement**: the
 *  red risk box says what it means, its checkbox is required, Share is disabled until it is
 *  ticked, and the request carries `accept_risk: true` only then (`shareRequest`). The tick
 *  belongs to one choice: another peer, another level or a reopened dialog starts unticked.
 *
 *  **A peer's request for more access is a card at the top** (#2062): who asks for what, its
 *  note as plain quoted text, *Review and grant* and *Decline*. **Review and grant changes
 *  nothing by itself**: it selects that peer and that level in the controls below and scrolls to
 *  them. For Send the risk box is then shown with its acknowledgement UNTICKED, and Share stays
 *  disabled until the operator ticks it. Granting is the ordinary Share action; no other control
 *  here grants a request.
 *
 *  What the other instance will see is stated in the dialog at all times, never behind a toggle.
 *  On a phone the body scrolls and the action row stays at the sheet's floor
 *  (`HudDialog.module.css` `.pinned`), so Share is reachable under a long list.
 *
 *  **A terminal (`kind="terminal"`, #2060)** is shared as its screen. Its dialog says the limit
 *  of what is hidden FIRST, directly under the session line and above the peer picker, so it is
 *  on screen when the dialog or the phone sheet opens: the operator reads it before choosing
 *  anything. Access offers View alone, as the one thing a terminal can be shared for: the levels
 *  of #2061 (Suggest, Send), the Send risk box and its acknowledgement belong to an API session
 *  and are not shown for a terminal at all, and the request is always `view` without
 *  `accept_risk` (the server refuses anything else for a terminal for good). The grant is made
 *  with the terminal session's key; the server stores its kind. */
export function SharePeerModal({
  sessionKey,
  title,
  agent,
  missionHeld = false,
  kind = "api",
  onClose,
  returnFocusTo,
}: {
  sessionKey: string;
  title: string;
  /** The agent's label, for the badge beside the title. */
  agent: string;
  /** A mission holds this session: it can only be watched, so only View is offered. */
  missionHeld?: boolean;
  /** What is shared: an API session's conversation (the default) or a terminal's screen. */
  kind?: ShareKind;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [fed, setFed] = useState<FederationState | null>(null);
  const [grants, setGrants] = useState<FederationGrant[] | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  // Always View when the dialog opens: nothing here reads an existing grant's level into it.
  const [level, setLevel] = useState<GrantLevel>(LEVEL_PRESELECTED);
  const [seconds, setSeconds] = useState<number | null>(null);
  // The choice (peer + level) the acknowledgement was ticked for; `null` = unticked.
  const [ackFor, setAckFor] = useState<string | null>(null);
  // The server said a mission holds the session (409 `held`), whatever the list said.
  const [heldSeen, setHeldSeen] = useState(false);
  const [stuck, setStuck] = useState<Stuck | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [done, setDone] = useState<Said | null>(null);
  const [now, setNow] = useState(nowSeconds);
  // The owner's agent-only instructions for this peer's turns (#2518), loaded from the chosen
  // peer's live grant; `guardrailsOf` is the grant (or peer) the draft was loaded for.
  const [guardrails, setGuardrails] = useState("");
  const [guardrailsOf, setGuardrailsOf] = useState<string | null>(null);
  // What peers ask for on this session (#2062), oldest first. `null` until the first read.
  const [requests, setRequests] = useState<AccessRequest[]>([]);
  const [declining, setDeclining] = useState<string | null>(null);
  const controlsRef = useRef<HTMLSpanElement | null>(null);
  // An answer applies only while the dialog is open for the session it was asked for. Declared
  // before the loading effect, so it is armed when that runs (StrictMode replay included).
  const ticket = useAnswerFence(sessionKey);

  const loadGrants = useCallback(() => {
    const current = ticket();
    return api.federationGrants(sessionKey).then(
      (r) => {
        if (!current()) return;
        setGrants(Array.isArray(r?.grants) ? r.grants : []);
        setNow(nowSeconds());
      },
      (e: unknown) => {
        if (current()) setLoadError(message(e, keep("peers.share.loadGrantsFailed")));
      },
    );
  }, [sessionKey, ticket]);

  // A terminal is View only for good (#2060): nobody can ask for more, so its dialog has no
  // request cards and asks for none (#2062).
  const askable = kind !== "terminal";
  const loadRequests = useCallback(() => {
    if (!askable) return Promise.resolve();
    const current = ticket();
    return Promise.resolve()
      .then(() => api.federationAccessRequests(sessionKey))
      .then(
        (r) => {
          if (current()) setRequests(pendingAccess(r?.access_requests));
        },
        () => {
          /* the cards are an extra: the dialog's own controls work without them */
        },
      );
  }, [sessionKey, ticket, askable]);

  useEffect(() => {
    const current = ticket();
    void loadRequests();
    api.federation().then(
      (state) => {
        if (current()) setFed(state);
      },
      (e: unknown) => {
        if (current()) setLoadError(message(e, keep("peers.share.loadPeersFailed")));
      },
    );
    void loadGrants();
  }, [loadGrants, loadRequests, ticket]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useFocusContainment({ active: true, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const peers = fed ? shareablePeers(fed.peers) : null;
  // The first peer is chosen until the operator picks one; a pick that is no longer listed (the
  // peer was revoked meanwhile) falls back the same way.
  const chosen = peers?.find((p) => p.peer_id === picked) ?? peers?.[0] ?? null;
  const live = grants ?? [];
  const existing = chosen ? grantFor(live, chosen.peer_id) : undefined;
  const held = missionHeld || heldSeen;
  // A terminal is shared as its screen, View only for good (#2060): the levels of #2061 are an API
  // session's. A mission-held session can only be watched. Either way, whatever was picked, the
  // choice is View, and so the request is `view` without `accept_risk`.
  const terminal = kind === "terminal";
  const chosenLevel: GrantLevel = held || terminal ? "view" : level;
  const expiry = expiryFor(chosenLevel, seconds);
  const peerId = chosen?.peer_id ?? null;
  const ticked = acknowledged(ackFor, peerId, chosenLevel);
  const choice = { peerId, level: chosenLevel, seconds: expiry.seconds, ackFor, missionHeld: held, kind };
  const shareable = canShare(choice);
  // Guardrails ride on turns, so they are offered where the peer can make one (#2518).
  const guardable = !terminal && (chosenLevel === "send" || chosenLevel === "suggest");
  const loadedFor = existing ? `grant:${existing.grant_id}` : peerId ? `peer:${peerId}` : null;
  if (loadedFor !== guardrailsOf) {
    setGuardrailsOf(loadedFor);
    setGuardrails(existing?.guardrails ?? "");
  }

  // A countdown moves: while a listed grant ends within a day, the clock is re-read.
  const counting = live.some((g) => grantEnds(g.expires_at, now).countdown);
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(() => setNow(nowSeconds()), 15_000);
    return () => clearInterval(timer);
  }, [counting]);

  /** A refused write: the fence being busy has its own state and a retry; a mission holding the
   *  session closes the two higher levels; anything else is the server's words. Never success. */
  const refused = (e: unknown, current: () => boolean, what: Stuck, fallback: Said) => {
    if (!current()) return;
    const status = e instanceof ApiError ? e.status : 0;
    const body = e instanceof ApiError ? e.record : null;
    if (isGrantBusy(status, body)) return setStuck(what);
    if (isHeldRefusal(status, body)) {
      setHeldSeen(true);
      setAckFor(null);
      return;
    }
    setError(message(e, fallback));
  };

  const share = async () => {
    // The request is built from the SAME state the button was enabled by; with Send unticked
    // there is no request to make.
    const body = shareRequest(choice);
    if (!chosen || busy || !body) return;
    const current = ticket();
    setBusy("share");
    setError(null);
    setDone(null);
    setStuck(null);
    try {
      // Guardrails go WITH the change (#2518, Hermes on #2525): the server commits them with the
      // level in one transaction, so a raise is never live under the instructions it replaced,
      // and a refused change keeps both. Sent only when the operator changed them here.
      const { grant } = existing
        ? await api.changeFederationGrant(existing.grant_id, {
            ...body,
            revision: existing.revision,
            ...(guardable && guardrails !== (existing.guardrails ?? "") ? { guardrails } : {}),
          })
        : await api.createFederationGrant({
            session_key: sessionKey,
            peer_id: chosen.peer_id,
            ...body,
            ...(guardable && guardrails.trim() ? { guardrails } : {}),
          });
      if (current()) {
        const until = grantEnds(grant.expires_at, nowSeconds());
        const values = { name: chosen.name, level: levelLabel(grant.level), until: until.text };
        setDone(until.countdown ? keep("peers.share.doneCountdown", values) : keep("peers.share.done", values));
        // One acknowledgement, one grant: renewing or sharing again asks again.
        setAckFor(null);
      }
    } catch (e) {
      refused(e, current, { what: "share" }, keep("peers.share.shareFailed"));
    } finally {
      // Whatever happened, the list is the server's: a refused change may mean it moved.
      await loadGrants();
      // A grant that now has what a request asked for marked it granted: its card goes.
      await loadRequests();
      if (current()) setBusy(null);
    }
  };

  /** **Review and grant: a preselection, and nothing else.** No request is sent. The peer and
   *  the level the request names are chosen in the dialog's own controls, the acknowledgement is
   *  cleared (so Send shows its risk box UNTICKED), and the controls are scrolled into view. */
  const review = (request: AccessRequest) => {
    // Only for the instance that asked: never a preselection for some other peer.
    if (!peers?.some((p) => p.peer_id === request.peer_id)) {
      setError(keep("peers.share.noLongerPaired"));
      return;
    }
    setPicked(request.peer_id);
    setLevel(request.level);
    setAckFor(null);
    setDone(null);
    setError(null);
    setStuck(null);
    setNow(nowSeconds());
    const controls = controlsRef.current;
    controls?.scrollIntoView?.({ block: "start" });
    controls?.parentElement
      ?.querySelector<HTMLElement>(`[role="radio"][data-level="${request.level}"]`)
      ?.focus({ preventScroll: true });
  };

  const decline = async (request: AccessRequest) => {
    if (declining || busy) return;
    const current = ticket();
    setDeclining(request.request_id);
    setError(null);
    try {
      await api.declineFederationAccess(request.request_id);
    } catch (e) {
      // Already answered (granted, withdrawn, expired) is not an error: the list says what it is.
      if (current() && !(e instanceof ApiError && e.status === 409))
        setError(message(e, keep("peers.share.declineFailed")));
    } finally {
      await loadRequests();
      if (current()) setDeclining(null);
    }
  };

  const revoke = async (grant: FederationGrant) => {
    if (busy) return;
    const current = ticket();
    setBusy(grant.grant_id);
    setError(null);
    setDone(null);
    setStuck(null);
    try {
      await api.revokeFederationGrant(grant.grant_id);
    } catch (e) {
      refused(e, current, { what: "revoke", grant }, keep("peers.common.revokeShareFailed"));
    } finally {
      await loadGrants();
      if (current()) setBusy(null);
    }
  };

  const titleId = "share-peer-title";
  const none = peers !== null && peers.length === 0;

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`${dlg.dialog} ${dlg.pinned} ${styles.dialog}`}
        data-testid="share-peer"
        data-kind={kind}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            {t("peers.share.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("peers.common.close")}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${styles.from}`}>
          <span className={dlg.fromLabel}>{t("peers.common.sessionLabel")}</span>
          <span className={dlg.fromTitle}>{title}</span>
          <span className={styles.tagBox}>{terminal ? t("peers.share.terminal") : agent}</span>
        </p>

        <div className={`${dlg.sheetBody} ${styles.body}`} data-testid="share-peer-body">
          {/* A terminal: the limit comes first, whatever else the body goes on to show. */}
          {terminal && (
            <div className={styles.limit} role="note" data-testid="share-peer-limit">
              <span className={styles.limitWord}>
                <Led tone="att" />
                {TERMINAL_LIMIT_WORD}
              </span>
              {TERMINAL_LIMIT_LEAD} <b>{TERMINAL_LIMIT_UNPROTECTED}</b>
              <span className={styles.limitNotShown} data-testid="share-peer-not-shown">
                {TERMINAL_NOT_SHOWN}
              </span>
              <span className={styles.limitDetail}>{TERMINAL_LIMIT_DETAIL}</span>
            </div>
          )}
          {loadError && (
            <p className={dlg.error} role="alert">
              {said(t, loadError)}
            </p>
          )}
          {peers === null && !loadError && (
            <p className={dlg.muted} role="status">
              {t("peers.share.loadingPeers")}
            </p>
          )}
          {none && (
            <div className={styles.none} data-testid="share-peer-none">
              <p className={styles.noneHead}>{t("peers.list.emptyHead")}</p>
              <p className={styles.help}>{t("peers.share.noneHelp")}</p>
              <Link className={styles.linkAction} to={settingsPath("peers")} onClick={onClose}>
                {t("peers.share.openSettings")}
              </Link>
            </div>
          )}
          {askable &&
            requests.map((r) => {
            const name = r.peer_name || t("peers.share.request.anyPeer");
            return (
              <article
                key={r.request_id}
                className={`${card.card} ${together.request}`}
                data-testid="access-request"
                data-level={r.level}
                aria-label={t("peers.share.request.aria", { name })}
              >
                <header className={card.head}>
                  <Led tone="att" />
                  <PeerBadge name={name} />
                  <span>{t("peers.share.request.asks")}</span>
                  <span className={card.word}>{t("peers.share.request.needsYou")}</span>
                </header>
                <p className={together.requestLead} data-testid="access-request-asks">
                  {accessAsks(name, r.level)}
                </p>
                {r.note && (
                  // A TEXT NODE in a quoted block: what another operator wrote, as characters.
                  <blockquote className={card.quote} data-testid="access-request-note">
                    {r.note}
                  </blockquote>
                )}
                <div className={card.actions}>
                  <button
                    type="button"
                    className={btn.primary}
                    disabled={declining !== null || busy !== null || peers === null}
                    data-testid="access-request-review"
                    onClick={() => review(r)}
                  >
                    {t("peers.share.request.review")}
                  </button>
                  <button
                    type="button"
                    className={btn.ghost}
                    disabled={declining !== null || busy !== null}
                    data-testid="access-request-decline"
                    onClick={() => void decline(r)}
                  >
                    {declining === r.request_id ? t("peers.share.request.declining") : t("peers.share.request.decline")}
                  </button>
                </div>
                <p className={card.note}>{accessReviewHint(r.level)}</p>
              </article>
            );
          })}
          {peers !== null && peers.length > 0 && (
            <>
              <span
                ref={controlsRef}
                className={`${dlg.label} ${styles.label} ${terminal ? "" : styles.first}`}
                id="share-peer-who"
              >
                {t("peers.share.peer")}
              </span>
              <div className={styles.tiles} role="radiogroup" aria-labelledby="share-peer-who">
                {peers.map((p) => {
                  const row = peerRowState(p, fed?.owner ?? false, now);
                  return (
                    <button
                      key={p.peer_id}
                      type="button"
                      role="radio"
                      aria-checked={chosen?.peer_id === p.peer_id}
                      className={styles.tile}
                      data-peer={p.peer_id}
                      onClick={() => {
                        setPicked(p.peer_id);
                        // Another peer is another choice: its acknowledgement is not this one's.
                        setAckFor(null);
                        setDone(null);
                        setError(null);
                        setStuck(null);
                      }}
                    >
                      <span className={styles.tileBody}>
                        <span className={styles.tileName}>{p.name}</span>
                      </span>
                      <span className={styles.state} data-testid="share-peer-state">
                        <Led tone={row.led} />
                        <span className={row.kind === "connected" ? styles.wordOk : undefined}>
                          {row.word}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              <span className={`${dlg.label} ${styles.label}`} id="share-peer-access">
                {t("peers.share.access")}
              </span>
              <div
                className={`${styles.tiles} ${terminal ? "" : styles.three}`}
                role="radiogroup"
                aria-labelledby="share-peer-access"
              >
                {(terminal ? TERMINAL_LEVELS : GRANT_LEVELS).map((l) => {
                  const off = held && l !== "view";
                  return (
                    <button
                      key={l}
                      type="button"
                      role="radio"
                      aria-checked={chosenLevel === l}
                      className={styles.tile}
                      data-level={l}
                      disabled={off}
                      onClick={() => {
                        if (l === chosenLevel) return;
                        setLevel(l);
                        // Another level is another choice: the acknowledgement starts over.
                        setAckFor(null);
                        setDone(null);
                        setError(null);
                        setStuck(null);
                        setNow(nowSeconds());
                      }}
                    >
                      <span className={styles.tileBody}>
                        <span className={styles.tileName}>{LEVEL_TILES[l].name}</span>
                        <span className={styles.tileDesc}>
                          {terminal ? t("peers.share.watchScreen") : LEVEL_TILES[l].desc}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              {held && !terminal && (
                <p className={styles.heldLine} data-testid="share-peer-held">
                  {MISSION_HELD_LINE}
                </p>
              )}
              {terminal && (
                <p className={styles.help} data-testid="share-peer-terminal-only">
                  {TERMINAL_VIEW_ONLY}
                </p>
              )}

              <span className={`${dlg.label} ${styles.label}`}>{t("peers.share.expires")}</span>
              <Seg
                options={LEVEL_EXPIRIES[chosenLevel].map((o) => ({
                  value: String(o.seconds),
                  label: o.label,
                }))}
                value={String(expiry.seconds)}
                onChange={(v) => {
                  setSeconds(Number(v));
                  setNow(nowSeconds());
                }}
                label={t("peers.share.expires")}
                className={styles.expiry}
                testId="share-peer-expiry"
              />
              {chosenLevel === "send" ? (
                <>
                  <p className={styles.help} data-testid="share-peer-hint">
                    {sendEndsText(expiry.span)}
                  </p>
                  {/* The only red edge in the dialog, with the word: what Send means, and the
                      acknowledgement Share waits for. */}
                  <div
                    className={styles.risk}
                    role="group"
                    aria-labelledby="share-peer-risk"
                    data-testid="share-peer-risk"
                  >
                    <span className={styles.riskWord} id="share-peer-risk">
                      <Led tone="down" />
                      {t("peers.share.risk")}
                    </span>
                    <p className={styles.riskText}>{sendRiskText(chosen?.name ?? t("peers.share.thePeer"))}</p>
                    <label className={styles.ack}>
                      <input
                        type="checkbox"
                        checked={ticked}
                        required
                        data-testid="share-peer-ack"
                        onChange={(e) =>
                          setAckFor(e.target.checked ? ackKey(peerId, chosenLevel) : null)
                        }
                      />
                      <span>{SEND_ACK}</span>
                    </label>
                  </div>
                </>
              ) : (
                <p className={styles.help} data-testid="share-peer-hint">
                  {t("peers.share.ends", { date: shortDate(now + expiry.seconds) })}
                </p>
              )}
              {guardable && (
                <GuardrailsField
                  value={guardrails}
                  onChange={setGuardrails}
                  audience={chosen?.name ?? t("peers.share.thePeer")}
                  disabled={busy !== null}
                />
              )}
              {chosen && chosen.connected === false && (
                <p className={styles.help} data-testid="share-peer-offline">
                  {terminal
                    ? t("peers.share.offlineScreen", { name: chosen.name })
                    : t("peers.share.offlineSession", { name: chosen.name })}
                </p>
              )}
              {existing && chosen && (
                <p className={styles.help} data-testid="share-peer-existing">
                  {t("peers.share.existing", {
                    name: chosen.name,
                    level: levelLabel(existing.level),
                    until: grantEnds(existing.expires_at, now).text,
                  })}
                </p>
              )}
            </>
          )}
          {/* Always visible, with or without a peer to pick: what leaves this instance. */}
          {!none && !terminal && (
            <p className={styles.disclosure} data-testid="share-peer-disclosure">
              {PEER_DISCLOSURE}
              <span>{PEER_DISCLOSURE_DETAIL}</span>
            </p>
          )}
          {!none && chosenLevel === "suggest" && (
            <p className={styles.help} data-testid="share-peer-suggest-line">
              {SUGGEST_LINE}
            </p>
          )}
          {error && (
            <p className={dlg.error} role="alert" data-testid="share-peer-error">
              {said(t, error)}
            </p>
          )}
          {stuck && (
            // The grant's fence was busy (a delivery under it is in flight): nothing changed.
            <div className={styles.stuck} role="alert" data-testid="share-peer-busy">
              <span>{GRANT_BUSY}</span>
              <button
                type="button"
                className={`${btn.ghost} ${btn.compact} ${styles.retry}`}
                disabled={busy !== null || (stuck.what === "share" && !shareable)}
                data-testid="share-peer-retry"
                onClick={() => void (stuck.what === "share" ? share() : revoke(stuck.grant))}
              >
                {t("peers.common.tryAgain")}
              </button>
            </div>
          )}
          {done && (
            <p className={styles.done} role="status" data-testid="share-peer-done">
              {said(t, done)}
            </p>
          )}

          {live.length > 0 && (
            <section className={styles.listSection} aria-labelledby="share-peer-live">
              <h3 id="share-peer-live" className={`${dlg.label} ${styles.label} ${styles.first}`}>
                {t("peers.share.sharedWith", { n: String(live.length) })}
              </h3>
              <ul className={styles.grants}>
                {live.map((g) => {
                  const row = grantRowState(g, "peer", now);
                  return (
                    <li
                      key={g.grant_id}
                      className={styles.grant}
                      data-testid="share-peer-grant"
                      data-level={g.level}
                    >
                      <span className={styles.grantMain}>
                        <span className={styles.grantTitle}>{row.title}</span>
                        <span className={styles.tagBox}>{row.level}</span>
                        <span
                          className={row.countdown ? styles.grantCountdown : styles.grantMeta}
                          data-testid="share-peer-until"
                        >
                          {row.until}
                        </span>
                      </span>
                      <button
                        type="button"
                        className={`${btn.danger} ${btn.compact} ${styles.revoke}`}
                        aria-label={t("peers.share.revokeAria", { title: row.title })}
                        disabled={busy !== null}
                        onClick={() => void revoke(g)}
                      >
                        {busy === g.grant_id ? t("peers.common.revoking") : t("peers.common.revoke")}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>

        <div className={`${dlg.actions} ${styles.actions}`}>
          <button type="button" className={dlg.cancel} onClick={onClose}>
            {t("peers.common.cancel")}
          </button>
          <button
            type="button"
            className={dlg.go}
            disabled={!shareable || busy !== null || grants === null}
            data-testid="share-peer-go"
            onClick={() => void share()}
          >
            {busy === "share" ? t("peers.share.sharing") : t("peers.share.share")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
