import { ChevronDown, ChevronUp, StickyNote } from "lucide-react";
import { Suspense, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import type { FederationGrant } from "../../lib/federation";
import {
  NOTES_QUERY,
  STRIP_POLL_MS,
  cleanEndedThreads,
  endedSummary,
  endedThreadWords,
  noteCountWords,
  notesInit,
  notesReduce,
  stripState,
  threadOf,
  watchingLine,
  type EndedThread,
  type StripRow,
} from "../../lib/federationTogether";
import { nowSeconds } from "../../lib/shareFormat";
import { useIsMobile } from "../../lib/useIsMobile";
import { Led } from "../hud/Meters";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import btn from "../ui/actionButton.module.css";
import menu from "../ui/menu.module.css";
import { NotesDrawer } from "./lazyFederation";
import { PeerBadge } from "./PeerBadge";
import styles from "./Together.module.css";
import { useAnswerFence } from "./useAnswerFence";

/** A call that never throws synchronously, whatever `api` is in a test double. */
const attempt = <T,>(call: () => Promise<T>): Promise<T> => Promise.resolve().then(call);

/** The owner's share strip (#2062), under the head of an API pane whose session has a live grant:
 *  who it is shared with, at which level and until when, and whether that operator is looking.
 *
 *  **Presence is a name and one bit.** `<peer> is watching` shows while the grants read says
 *  `watching`, and goes when it clears. No device, no count, no time, nothing kept.
 *
 *  **One notes thread per grant, chosen explicitly.** Each row has its own Notes control; the
 *  collapsed strip's control opens a picker that lists each peer. The open thread is a grant id,
 *  and the drawer is keyed by it, so a draft for one peer is never in the box for another.
 *
 *  **An ended thread can be opened again** (#2062). The operator may read a thread for seven days
 *  after its grant ended; the grants read names those (`ended_threads`), and the strip lists them
 *  below the live rows, grey and read-only: one row, or one control with a picker for several.
 *  A bell link to such a thread opens it too.
 *
 *  **On a phone it starts as one line**: the peer (or the count), the end and Notes, with a green
 *  LED while somebody watches. Tapping the line lists the whole strip; the arrow folds it again.
 *
 *  With no live grant and no ended thread it renders nothing. */
export function ShareStrip({
  sessionKey,
  sharesOpen,
  anchor,
  onOpenShare,
  onGrants,
}: {
  sessionKey: string;
  /** The share dialog is open: when it closes the grants are read again at once. */
  sharesOpen: boolean;
  /** The pane the notes drawer sits over. */
  anchor: HTMLElement | null;
  onOpenShare: (trigger: HTMLElement | null) => void;
  /** The live grants, for what else in the pane depends on them (who may answer a request). */
  onGrants?: (grants: FederationGrant[]) => void;
}) {
  const t = useT();
  const [grants, setGrants] = useState<FederationGrant[]>([]);
  const [ended, setEnded] = useState<EndedThread[]>([]);
  const [now, setNow] = useState(nowSeconds);
  const [open, setOpen] = useState<boolean | null>(null);
  const isMobile = useIsMobile();
  // Folding swaps the control that was pressed for its counterpart: focus goes along with it.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    toggleRef.current?.focus({ preventScroll: true });
  }, [open]);
  const fold = (next: boolean) => {
    refocus.current = true;
    setOpen(next);
  };
  const [notes, dispatch] = useReducer(notesReduce, notesInit);
  const [thread, setThread] = useState<{
    grantId: string;
    peer: string;
    trigger: HTMLElement | null;
    /** Opened from an ended row: read-only, readable until this date. */
    ended?: { until: number };
  } | null>(null);
  const [epoch, setEpoch] = useState(0);
  // The epoch of the latest render, for a note write whose answer outlives its drawer.
  const epochNow = useRef(epoch);
  useLayoutEffect(() => {
    epochNow.current = epoch;
  });
  const tell = useRef(onGrants);
  useLayoutEffect(() => {
    tell.current = onGrants;
  });
  // Whether this strip is mounted for THIS session: a fence armed in an effect body, so
  // StrictMode's replay arms it again (`useAnswerFence`, #2061). Declared before the read.
  const ticket = useAnswerFence(sessionKey);

  // Another session in the same pane: nothing of the old one stays, drafts included.
  const [shown, setShown] = useState(sessionKey);
  if (shown !== sessionKey) {
    setShown(sessionKey);
    setGrants([]);
    setEnded([]);
    setThread(null);
    setOpen(null);
    setEpoch((n) => n + 1);
    dispatch({ type: "reset" });
  }

  // The grants read: on mount, every few seconds (the `watching` bit lasts 30 s on the server),
  // and again at once when the share dialog or a thread opens or closes (a grant or a count may
  // have changed). Fenced by the session: an answer for another session's pane is dropped.
  const threadOpen = thread !== null;
  useEffect(() => {
    // One controller per run of this effect: its cleanup (a session change, the dialog or a
    // thread opening or closing, the unmount, StrictMode's replay) stops this run's answers.
    const ctl = new AbortController();
    const current = ticket();
    // Reads of one run can overlap (a slow answer, the next tick): each takes a number when it
    // starts, and one that lands after a later one was applied is dropped.
    const order = { started: 0, applied: 0 };
    const read = async () => {
      const n = ++order.started;
      try {
        const answer = await attempt(() => api.federationGrants(sessionKey));
        if (ctl.signal.aborted || !current() || n < order.applied) return;
        order.applied = n;
        const list = Array.isArray(answer?.grants) ? answer.grants : [];
        setGrants(list);
        setEnded(cleanEndedThreads(answer?.ended_threads));
        setNow(nowSeconds());
        tell.current?.(list);
      } catch {
        /* the strip keeps what it showed; the next read corrects it */
      }
    };
    void read();
    const timer = setInterval(() => void read(), STRIP_POLL_MS);
    return () => {
      ctl.abort();
      clearInterval(timer);
    };
  }, [sessionKey, sharesOpen, threadOpen, ticket]);

  const strip = stripState(grants, now, isMobile ? open === true : open);
  const rows = strip.rows;
  // A phone's one-line form, for any number of grants, until the operator opens it.
  const phoneLine = isMobile && open !== true && rows.length > 0;
  const only = rows.length === 1 ? rows[0] : null;

  // A bell entry for a note names its grant (`?notes=<grant id>`): that thread opens, once.
  const [params, setParams] = useSearchParams();
  const wanted = params.get(NOTES_QUERY);
  const [handled, setHandled] = useState<string | null>(null);
  const linked = wanted && wanted !== handled ? rows.find((r) => r.grantId === wanted) : undefined;
  const linkedEnded = wanted && wanted !== handled && !linked ? ended.find((t) => t.grantId === wanted) : undefined;
  if (wanted && linked) {
    setHandled(wanted);
    setThread({ grantId: linked.grantId, peer: linked.peer, trigger: null });
  } else if (wanted && linkedEnded) {
    setHandled(wanted);
    setThread({ grantId: linkedEnded.grantId, peer: linkedEnded.peer, trigger: null, ended: { until: linkedEnded.until } });
  } else if (!wanted && handled) setHandled(null);
  useEffect(() => {
    if (!handled || params.get(NOTES_QUERY) !== handled) return;
    const next = new URLSearchParams(params);
    next.delete(NOTES_QUERY);
    setParams(next, { replace: true });
  }, [handled, params, setParams]);

  // A live row wins over an ended entry of the same grant (it cannot happen: a grant id never
  // comes back), as the writable thread.
  const endedRows = ended.filter((t) => !rows.some((r) => r.grantId === t.grantId));
  if (rows.length === 0 && endedRows.length === 0 && !thread) return null;

  const openEnded = (t: EndedThread, trigger: HTMLElement | null) =>
    setThread({ grantId: t.grantId, peer: t.peer, trigger, ended: { until: t.until } });
  const endedStrip = endedRows.length > 0 && (
    <div
      className={`${styles.strip} ${styles.stripEnded}`}
      role="note"
      aria-label={t("peers.strip.endedAria")}
      data-testid="strip-ended"
    >
      {endedRows.length === 1 ? (
        <div className={styles.stripRow} data-testid="strip-ended-row" data-grant={endedRows[0].grantId}>
          <span className={styles.stripMain}>
            {rich(t("peers.strip.notesWith", protect({ peer: endedRows[0].peer })), [
              (s) => <span>{s}</span>,
              (s) => <PeerBadge name={s} />,
            ])}
            <span>· {endedThreadWords(endedRows[0])}</span>
          </span>
          <button
            type="button"
            className={`${btn.ghost} ${btn.compact} ${styles.stripTool}`}
            aria-label={t("peers.strip.endedNotesAria", { name: endedRows[0].peer })}
            data-testid="strip-ended-notes"
            data-grant={endedRows[0].grantId}
            onClick={(e) => openEnded(endedRows[0], e.currentTarget)}
          >
            <StickyNote size={13} aria-hidden="true" /> {t("peers.common.notes")}
          </button>
        </div>
      ) : (
        <div className={styles.stripRow}>
          <span className={styles.stripMain}>{endedSummary(endedRows.length)}</span>
          <AnchoredMenu
            label={t("peers.strip.endedPick")}
            trigger={
              <>
                <StickyNote size={13} aria-hidden="true" /> {t("peers.common.notes")}
              </>
            }
            triggerClassName={`${btn.ghost} ${btn.compact} ${styles.stripTool}`}
            triggerTestId="strip-ended-pick"
            menuTestId="strip-ended-picker"
            focus="first-item"
            portal
            classes={{ wrap: styles.pickerWrap, panel: styles.pickerPanel, items: styles.pickerItems }}
          >
            {(close, trigger) =>
              endedRows.map((t) => (
                <button
                  key={t.grantId}
                  type="button"
                  role="menuitem"
                  className={menu.item}
                  data-grant={t.grantId}
                  onClick={() => {
                    close();
                    openEnded(t, trigger());
                  }}
                >
                  <PeerBadge name={t.peer} />
                  <span className={styles.pickerCount}>
                    {noteCountWords(t.notes)} · {endedThreadWords(t)}
                  </span>
                </button>
              ))
            }
          </AnchoredMenu>
        </div>
      )}
    </div>
  );

  // The phone line keeps Notes as an icon; its name is the accessible one.
  const noteTool = phoneLine
    ? `${btn.icon} ${btn.compact} ${styles.stripTool}`
    : `${btn.ghost} ${btn.compact} ${styles.stripTool}`;
  const notesButton = (row: StripRow) => (
    <button
      type="button"
      className={noteTool}
      aria-label={t("peers.notes.title", { name: row.peer })}
      data-testid="strip-notes"
      data-grant={row.grantId}
      onClick={(e) => setThread({ grantId: row.grantId, peer: row.peer, trigger: e.currentTarget })}
    >
      <StickyNote size={13} aria-hidden="true" /> {!phoneLine && t("peers.common.notes")}
    </button>
  );
  const notesPicker = (
    <AnchoredMenu
      label={t("peers.strip.pick")}
      trigger={
        <>
          <StickyNote size={13} aria-hidden="true" /> {!phoneLine && t("peers.common.notes")}
        </>
      }
      triggerClassName={noteTool}
      triggerTestId="strip-notes-pick"
      menuTestId="strip-notes-picker"
      focus="first-item"
      portal
      classes={{ wrap: styles.pickerWrap, panel: styles.pickerPanel, items: styles.pickerItems }}
    >
      {(close, trigger) =>
        rows.map((row) => (
          <button
            key={row.grantId}
            type="button"
            role="menuitem"
            className={menu.item}
            data-grant={row.grantId}
            onClick={() => {
              close();
              setThread({ grantId: row.grantId, peer: row.peer, trigger: trigger() });
            }}
          >
            <PeerBadge name={row.peer} />
            <span className={styles.pickerCount}>{noteCountWords(row.notes)}</span>
          </button>
        ))
      }
    </AnchoredMenu>
  );
  const watching = (row: StripRow) =>
    row.watching && (
      <span className={styles.state} data-testid="strip-watching">
        <Led tone="up" />
        <span className={styles.wordOk}>{watchingLine(row.peer)}</span>
      </span>
    );

  return (
    <>
      {rows.length > 0 && (
        <div className={styles.strip} role="note" aria-label={t("peers.strip.aria")} data-testid="share-strip">
          {phoneLine ? (
            <div
              className={`${styles.stripRow} ${styles.stripLine}`}
              data-testid={only ? "strip-row" : undefined}
              data-grant={only?.grantId}
            >
              <button
                ref={toggleRef}
                type="button"
                className={styles.stripMain}
                aria-expanded={false}
                data-testid="strip-toggle"
                onClick={() => fold(true)}
              >
                {rows.some((row) => row.watching) && (
                  <span className={styles.state} data-testid="strip-watching">
                    <Led tone="up" />
                    <span className="sr-only">
                      {rows
                        .filter((row) => row.watching)
                        .map((row) => watchingLine(row.peer))
                        .join(", ")}
                    </span>
                  </span>
                )}
                {only ? (
                  <>
                    {rich(t("peers.strip.sharedWith", protect({ peer: only.peer })), [
                      (s) => <span className="sr-only">{s}</span>,
                      (s) => <PeerBadge name={s} />,
                    ])}
                    <span className={styles.stripEnds} data-testid="strip-ends">
                      {only.until.text}
                    </span>
                  </>
                ) : (
                  <span className={styles.stripEnds}>{strip.summary}</span>
                )}
                <ChevronDown className={styles.stripChevron} size={16} aria-hidden="true" />
              </button>
              {only ? notesButton(only) : notesPicker}
            </div>
          ) : rows.length === 1 ? (
            <div className={styles.stripRow} data-testid="strip-row" data-grant={rows[0].grantId}>
              <button
                type="button"
                className={styles.stripMain}
                data-testid="strip-open"
                onClick={(e) => onOpenShare(e.currentTarget)}
              >
                {rich(t("peers.strip.sharedWith", protect({ peer: rows[0].peer })), [
                  (s) => <span>{s}</span>,
                  (s) => <PeerBadge name={s} />,
                ])}
                <span>
                  · {rows[0].access} · {rows[0].until.countdown ? <b>{rows[0].until.text}</b> : rows[0].until.text}
                </span>
              </button>
              {isMobile && (
                <button
                  ref={toggleRef}
                  type="button"
                  className={`${btn.icon} ${btn.compact} ${styles.stripTool}`}
                  aria-expanded
                  aria-label={t("peers.strip.hide")}
                  data-testid="strip-toggle"
                  onClick={() => fold(false)}
                >
                  <ChevronUp size={16} aria-hidden="true" />
                </button>
              )}
              {watching(rows[0])}
              {notesButton(rows[0])}
            </div>
          ) : (
            <>
              <div className={styles.stripRow}>
                <button
                  type="button"
                  className={`${styles.stripMain} ${strip.collapsed ? "" : styles.stripTitle}`}
                  data-testid="strip-open"
                  onClick={(e) => onOpenShare(e.currentTarget)}
                >
                  {strip.summary}
                </button>
                <button
                  ref={toggleRef}
                  type="button"
                  className={`${btn.ghost} ${btn.compact} ${styles.stripTool}`}
                  aria-expanded={!strip.collapsed}
                  data-testid="strip-toggle"
                  onClick={() => fold(strip.collapsed)}
                >
                  {strip.collapsed ? t("peers.strip.show") : t("peers.strip.hide")}
                </button>
                {strip.collapsed && notesPicker}
              </div>
              {!strip.collapsed &&
                rows.map((row) => (
                  <div key={row.grantId} className={styles.stripRow} data-testid="strip-row" data-grant={row.grantId}>
                    <span className={styles.stripMain}>
                      <PeerBadge name={row.peer} />
                      <span>
                        · {row.access} · {row.until.countdown ? <b>{row.until.text}</b> : row.until.text}
                      </span>
                    </span>
                    {watching(row)}
                    {notesButton(row)}
                  </div>
                ))}
            </>
          )}
        </div>
      )}
      {!phoneLine && endedStrip}
      <Suspense fallback={null}>
        {thread && (
          <NotesDrawer
            // Keyed by the grant: another peer's thread is another drawer, with its own box.
            key={thread.grantId}
            side="owner"
            grantId={thread.grantId}
            other={thread.peer}
            thread={threadOf(notes, thread.grantId)}
            dispatch={dispatch}
            epoch={epoch}
            stillCurrent={(e) => ticket()() && epochNow.current === e}
            anchor={anchor}
            onClose={() => setThread(null)}
            returnFocusTo={thread.trigger}
            readOnly={thread.ended !== undefined}
            readableUntil={thread.ended?.until || undefined}
          />
        )}
      </Suspense>
    </>
  );
}
