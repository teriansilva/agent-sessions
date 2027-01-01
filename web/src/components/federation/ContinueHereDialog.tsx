import { X } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useConfig } from "../../app/config";
import { eligibleFor, engineLabel, resolveDefault, useEngineRoster } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  CONTINUE_BUILDING,
  CONTINUE_BUILDING_NOTE,
  CONTINUE_LEAD,
  CONTINUE_PREVIEW_HEAD,
  CONTINUE_PREVIEW_NOTE,
  CONTINUE_WARNING_WORD,
  continueExplains,
  continueInit,
  continueReduce,
  continueWarning,
  CONTINUE_RETRY_EXPIRED,
  CONTINUE_RETRY_LOST,
  recordLabel,
  seedParts,
  startedFrom,
  type ContinueMade,
  type ContinueMode,
} from "../../lib/federationTogether";
import type { HandoffCommitted } from "../../types/api";
import { FolderPickerModal } from "../FolderPickerModal";
import { handStart } from "../structured/startHandoff";
import dlg from "../HudDialog.module.css";
import { Led } from "../hud/Meters";
import { useFocusContainment } from "../pulse/useModalDrawer";
import btn from "../ui/actionButton.module.css";
import { PeerBadge } from "./PeerBadge";
import share from "./SharePeer.module.css";
import styles from "./Together.module.css";
import { useAnswerFence } from "./useAnswerFence";

const statusOf = (e: unknown) => (e instanceof ApiError ? e.status : 0);
const codeOf = (e: unknown) =>
  e instanceof ApiError ? (e.record as { code?: unknown } | null | undefined)?.code : undefined;
const baseName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;

/** The warning that stands before every control of this dialog, and over the preview. */
function Warning({ owner }: { owner: string }) {
  const t = useT();
  return (
    <div className={styles.warning} role="note" data-testid="continue-warning">
      <p className={styles.warningWord}>
        <Led tone="att" />
        {said(t, CONTINUE_WARNING_WORD)}
      </p>
      <p className={styles.warningText}>{continueWarning(owner)}</p>
    </div>
  );
}

/** **Continue here…** (#2062): start this instance's OWN session from what it may read of a
 *  session a peer shares.
 *
 *  **The warning comes first.** After the opening sentence and before any control, on the
 *  attention edge: the text comes from another instance, and the agent is told to treat it as
 *  information, not instructions. It is on screen when the phone sheet opens.
 *
 *  **Preparing creates nothing.** The stages follow the server's prepare → preview → create
 *  (`continueReduce`). Quick copy and Summary both end in the PREVIEW: the seed as plain text,
 *  with the record delimited and labelled. Only *Start session* there calls create, and the
 *  server honours it only after its own last re-read of the source. *Back* and *Cancel* create
 *  nothing. A share that ends while preparing or at create says *Nothing was created.* A create
 *  that got no usable answer (the network, a 5xx, anything unlisted) says neither: the session
 *  may exist, the handle is spent, and the dialog ends on *Check your sessions* with Close only.
 *
 *  **Not editable.** The preview is what the server prepared; this dialog sends back a handle
 *  and a folder, never text. The seed is shown as text nodes only. */
export function ContinueHereDialog({
  peerId,
  grantId,
  owner,
  title,
  onClose,
  returnFocusTo,
}: {
  peerId: string;
  grantId: string;
  owner: string;
  title: string;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const navigate = useNavigate();
  const config = useConfig();
  const roster = useEngineRoster();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [state, dispatch] = useReducer(continueReduce, continueInit);
  const [mode, setMode] = useState<ContinueMode>("quick");
  const [pickedEngine, setPickedEngine] = useState<string | null>(null);
  const [pickedCwd, setPickedCwd] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [folderOpen, setFolderOpen] = useState<HTMLElement | null>(null);
  const flight = useRef<AbortController | null>(null);
  // An answer applies only while this dialog is open for the share it was asked for: a fence
  // armed in an effect body, so StrictMode's replay arms it again (`useAnswerFence`, #2061). A
  // prepare in flight is aborted when the dialog goes.
  const ticket = useAnswerFence(`${peerId}/${grantId}`);
  useEffect(() => () => flight.current?.abort(), []);

  // The normal new-session choices: the operator's default agent that can take a seed, and the
  // operator's default folder. Changed through the existing controls.
  const targets = roster.engines.filter((e) => eligibleFor(e, "handoff"));
  const fallback = resolveDefault(roster.engines, config?.agent_defaults?.default_engine ?? null, "handoff").engine;
  const engine = pickedEngine && targets.some((e) => e.id === pickedEngine) ? pickedEngine : fallback;
  // Skip permission prompts (#2487): starts at the operator's own default for new sessions, and is
  // decided beside the preview, where the text the agent will get is on screen. The choice belongs
  // to the agent it was made for. An API agent that can't skip asks; a console agent always can.
  const [skipChoice, setSkipChoice] = useState<{ engine: string; value: boolean } | null>(null);
  const target = targets.find((e) => e.id === engine);
  const isApi = target?.runtime === "api";
  const canSkip = !!target && (!isApi || target.api?.can_bypass === true);
  const skip =
    canSkip && (skipChoice?.engine === engine ? skipChoice.value : config?.agent_defaults?.bypass === true);
  const cwd = pickedCwd ?? (config?.default_project || config?.project_roots?.[0] || "");

  const view = state.view;
  const busy = view.stage === "creating" || (view.stage === "undelivered" && view.retrying);
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useFocusContainment({ active: !folderOpen, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy || folderOpen) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy, folderOpen]);

  const prepare = () => {
    if (view.stage !== "choose" || !engine || !cwd) return;
    const token = state.token + 1;
    const ctl = new AbortController();
    flight.current = ctl;
    const current = ticket();
    dispatch({ type: "prepare", mode });
    api.prepareFederationContinue(peerId, grantId, { target_engine: engine, mode }, ctl.signal).then(
      (answer) => {
        if (current() && !ctl.signal.aborted) dispatch({ type: "prepared", token, answer, mode });
      },
      (e: unknown) => {
        if (!current() || ctl.signal.aborted) return;
        dispatch({
          type: "failed",
          token,
          status: statusOf(e),
          code: codeOf(e),
          message: e instanceof ApiError ? e.message : "",
          owner,
        });
      },
    );
  };
  const back = () => {
    flight.current?.abort();
    dispatch({ type: "back" });
  };
  const open = (made: ContinueMade, bypass: boolean) => {
    navigate(`/s/${encodeURIComponent(made.engine)}/${encodeURIComponent(made.native)}`, {
      state: { fresh: { cwd: made.cwd, bypass } },
    });
    onClose();
  };
  /** An API agent's session answers with its brief's delivery (#2141): only a brief the session
   *  took (or one its pane owns from here, `not_sent` / `uncertain`) opens it. Not taken yet
   *  (`null`) keeps the dialog, with Try again; withheld says so. A console session has no
   *  `delivery`: its brief is typed at launch, as before. */
  const settle = (made: HandoffCommitted, token: number, retryHandle: string | null, bypass: boolean) => {
    const where = { id: made.id, engine: made.engine, native: made.native, cwd: made.cwd };
    if (made.api && (made.delivery === null || made.delivery === undefined)) {
      dispatch({ type: "undelivered", token, made: where, retryHandle, detail: made.detail ?? null });
      return;
    }
    if (made.delivery === "withheld") {
      dispatch({ type: "withheld", token, made: where });
      return;
    }
    open(where, bypass);
  };
  /** THE one place a session is created: Start session, in the preview. */
  const create = async () => {
    if (view.stage !== "preview" || !cwd) return;
    const token = state.token + 1;
    const { handle } = view.prepared;
    const current = ticket();
    dispatch({ type: "create" });
    try {
      const made = await api.createFederationContinue(peerId, grantId, handle, cwd, isApi && skip);
      // Remembered in this tab only: the new session's strip. The server keeps no link back.
      startedFrom.set(made.id, owner);
      // A session that skips prompts is started only now that the create's answer is here, as New
      // session and the handoff do (#1339, #2141); the server sends the brief once it is ready.
      if (made.delivery === "pending_start") handStart(made.id, api.structuredStart(made.id));
      if (!current()) return;
      settle(made, token, made.retry_handle || null, skip);
    } catch (e) {
      // The real outcome, shown once: a failed create is never sent again from here. One that
      // got no usable answer may have created the session: the dialog says so and offers no
      // second create (`continueReduce`, `unconfirmed`).
      if (!current()) return;
      dispatch({
        type: "failed",
        token,
        status: statusOf(e),
        code: codeOf(e),
        message: e instanceof ApiError ? e.message : "",
        owner,
      });
    }
  };

  /** Try again: the handoff's own commit, for the SAME binding (the server replays it: the same
   *  session, the same brief under the same operation id). Never a new create, never a second
   *  session; its options are the ones the create fixed. Only a session that asks can be here: one
   *  that skips prompts takes its brief after its start, never at the create. */
  const retry = async () => {
    if (view.stage !== "undelivered" || view.retrying || !view.retryHandle) return;
    const token = state.token + 1;
    const handle = view.retryHandle;
    const current = ticket();
    dispatch({ type: "retry" });
    let made: HandoffCommitted;
    try {
      made = await api.commitHandoff(handle, undefined, { bypass: false, archive_source: false });
    } catch (e) {
      if (!current()) return;
      const status = statusOf(e);
      dispatch({
        type: "retry_failed",
        token,
        final: status === 404,
        text:
          status === 404
            ? CONTINUE_RETRY_EXPIRED
            : e instanceof ApiError && status < 500
              ? keep("peers.continue.retryRefused", { message: e.message })
              : CONTINUE_RETRY_LOST,
      });
      return;
    }
    if (!current()) return;
    settle(made, token, handle, false);
  };

  const titleId = "continue-here-title";
  const prepared = view.stage === "preview" || view.stage === "creating" ? view.prepared : null;
  const parts = prepared ? seedParts(prepared.preview) : null;
  const dismissable = !busy;

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={dismissable ? onClose : undefined}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={view.stage === "preparing" || busy}
        className={`${dlg.dialog} ${dlg.pinned} ${styles.dialog}`}
        // Opened from a menu: the menu's focus restore leaves focus here rather than on its trigger.
        data-focus-claim=""
        data-testid="continue-here"
        data-stage={view.stage}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            {t("peers.continue.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("peers.common.close")}
            disabled={!dismissable}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${share.from}`}>
          <span className={dlg.fromLabel}>{t("peers.common.sessionLabel")}</span>
          <span className={dlg.fromTitle}>{title}</span>
          <PeerBadge name={owner} />
        </p>

        <div className={`${dlg.sheetBody} ${share.body}`} data-testid="continue-body">
          {view.stage === "choose" && (
            <>
              <p className={styles.lead} data-testid="continue-lead">
                {said(t, CONTINUE_LEAD)}
              </p>
              {/* Before any control. */}
              <Warning owner={owner} />
              <p className={`${styles.help} ${styles.helpFirst}`}>{continueExplains(owner)}</p>
              <span className={`${dlg.label} ${share.label}`}>{t("peers.continue.newSession")}</span>
              <div className={styles.summaryRow} data-testid="continue-target">
                <span>
                  {rich(
                    t(
                      "peers.continue.target",
                      protect({
                        project: cwd ? baseName(cwd) : t("peers.continue.chooseFolderShort"),
                        agent: engine ? engineLabel(engine) : t("peers.continue.noAgent"),
                      }),
                    ),
                    [(s) => <b>{s}</b>, (s) => <b>{s}</b>],
                  )}
                </span>
                <button
                  type="button"
                  className={`${btn.ghost} ${btn.compact}`}
                  aria-expanded={changing}
                  data-testid="continue-change"
                  onClick={() => setChanging((v) => !v)}
                >
                  {t("peers.continue.change")}
                </button>
              </div>
              {changing && (
                <div className={styles.change}>
                  <div className={share.tiles} role="radiogroup" aria-label={t("peers.continue.agentAria")}>
                    {targets.map((e) => (
                      <button
                        key={e.id}
                        type="button"
                        role="radio"
                        aria-checked={engine === e.id}
                        className={share.tile}
                        data-engine={e.id}
                        onClick={() => setPickedEngine(e.id)}
                      >
                        <span className={share.tileBody}>
                          <span className={share.tileName}>{engineLabel(e.id)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className={btn.ghost}
                    data-testid="continue-folder"
                    onClick={(e) => setFolderOpen(e.currentTarget)}
                  >
                    {cwd ? t("peers.continue.folder", { path: cwd }) : t("peers.continue.chooseFolder")}
                  </button>
                </div>
              )}
              <span className={`${dlg.label} ${share.label}`} id="continue-mode">
                {t("peers.continue.copyAs")}
              </span>
              <div className={`${share.tiles} ${styles.tilesTwo}`} role="radiogroup" aria-labelledby="continue-mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "quick"}
                  className={share.tile}
                  data-mode="quick"
                  onClick={() => setMode("quick")}
                >
                  <span className={share.tileBody}>
                    <span className={share.tileName}>{t("peers.continue.quick")}</span>
                    <span className={share.tileDesc}>{t("peers.continue.quickDesc")}</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "ai"}
                  className={share.tile}
                  data-mode="ai"
                  onClick={() => setMode("ai")}
                >
                  <span className={share.tileBody}>
                    <span className={share.tileName}>{t("peers.continue.summary")}</span>
                    <span className={share.tileDesc}>{t("peers.continue.summaryDesc")}</span>
                  </span>
                </button>
              </div>
              {view.error && (
                <p className={dlg.error} role="alert" data-testid="continue-error">
                  {view.error}
                </p>
              )}
            </>
          )}
          {view.stage === "preparing" && (
            <div role="status" data-testid="continue-preparing">
              <p className={styles.lead}>{view.mode === "ai" ? said(t, CONTINUE_BUILDING) : t("peers.continue.preparing")}</p>
              {/* The Acquiring scan bar: work in progress, never a fake percentage. */}
              <div className={`nj-acquire ${styles.progress}`} aria-hidden="true" />
              <p className={`${styles.help} ${styles.helpFirst}`}>{said(t, CONTINUE_BUILDING_NOTE)}</p>
            </div>
          )}
          {prepared && parts && (
            <>
              <p className={styles.lead}>{said(t, CONTINUE_PREVIEW_HEAD)}</p>
              <Warning owner={owner} />
              {prepared.notice && (
                <p className={`${styles.help} ${styles.helpFirst}`} data-testid="continue-notice">
                  {prepared.notice}
                </p>
              )}
              <label className={`${styles.skip} ${skip ? styles.skipOn : ""} ${canSkip ? "" : styles.skipOff}`}>
                <input
                  type="checkbox"
                  className={styles.skipBox}
                  data-testid="continue-skip"
                  checked={skip}
                  disabled={busy || !canSkip}
                  onChange={(e) => engine && setSkipChoice({ engine, value: e.target.checked })}
                />
                <span className={styles.skipText}>
                  {t("peers.continue.skip")}
                  <span className={styles.skipHint}>
                    {!canSkip
                      ? t("peers.continue.skipUnavailable", protect({ agent: engine ? engineLabel(engine) : "" }))
                      : skip
                        ? t("peers.continue.skipOn")
                        : t("peers.continue.skipOff")}
                  </span>
                </span>
              </label>
              <span className={`${dlg.label} ${share.label}`}>{t("peers.continue.firstMessage")}</span>
              {/* Text nodes only. The record is delimited and labelled; it is never markup. */}
              {parts.before && (
                <p className={styles.seedLine} data-testid="continue-seed-before">
                  {parts.before}
                </p>
              )}
              <figure className={styles.seedRecord} data-testid="continue-record">
                <figcaption>{recordLabel(owner)}</figcaption>
                <pre tabIndex={0}>{parts.record}</pre>
              </figure>
              {parts.after && <p className={styles.seedLine}>{parts.after}</p>}
              <p className={`${styles.help} ${styles.helpFirst}`}>{said(t, CONTINUE_PREVIEW_NOTE)}</p>
            </>
          )}
          {(view.stage === "ended" || view.stage === "offline" || view.stage === "unconfirmed") && (
            <div
              className={styles.unavailable}
              role="alert"
              data-testid={view.stage === "unconfirmed" ? "continue-unconfirmed" : "continue-unavailable"}
            >
              <p className={styles.unavailableWord}>
                <Led tone={view.stage === "unconfirmed" ? "att" : "idle"} />
                {view.stage === "ended"
                  ? t("peers.continue.unavailable")
                  : view.stage === "offline"
                    ? t("peers.continue.offline")
                    : t("peers.continue.unconfirmed")}
              </p>
              <p className={styles.warningText}>{said(t, view.text)}</p>
            </div>
          )}
          {view.stage === "undelivered" && (
            <div className={styles.unavailable} role="alert" data-testid="continue-undelivered">
              <p className={styles.unavailableWord}>
                <Led tone="att" />
                {t("peers.continue.notSent")}
              </p>
              <p className={styles.warningText} data-testid="continue-undelivered-text">
                {said(t, view.text)}
              </p>
              {view.detail && (
                <p className={`${styles.help} ${styles.helpFirst}`} data-testid="continue-undelivered-detail">
                  {view.detail}
                </p>
              )}
            </div>
          )}
        </div>

        <div className={`${dlg.actions} ${share.actions}`}>
          {view.stage === "choose" && (
            <>
              <button type="button" className={dlg.cancel} onClick={onClose}>
                {t("peers.common.cancel")}
              </button>
              <button
                type="button"
                className={dlg.go}
                disabled={!engine || !cwd}
                data-testid="continue-prepare"
                onClick={prepare}
              >
                {mode === "ai" ? t("peers.continue.buildSummary") : t("peers.continue.preview")}
              </button>
            </>
          )}
          {view.stage === "preparing" && (
            <button type="button" className={dlg.cancel} data-testid="continue-cancel" onClick={back}>
              {t("peers.common.cancel")}
            </button>
          )}
          {prepared && (
            <>
              <button type="button" className={dlg.cancel} disabled={busy} data-testid="continue-back" onClick={back}>
                {t("peers.continue.back")}
              </button>
              <button
                type="button"
                className={dlg.go}
                disabled={busy || !cwd}
                data-testid="continue-start"
                onClick={() => void create()}
              >
                {busy ? t("peers.continue.starting") : t("peers.continue.start")}
              </button>
            </>
          )}
          {(view.stage === "ended" ||
            view.stage === "offline" ||
            view.stage === "unconfirmed" ||
            view.stage === "undelivered") && (
            <button type="button" className={dlg.cancel} data-testid="continue-close" disabled={busy} onClick={onClose}>
              {t("peers.common.close")}
            </button>
          )}
          {view.stage === "undelivered" && view.retryHandle && (
            <button
              type="button"
              className={dlg.go}
              disabled={view.retrying}
              data-testid="continue-retry"
              onClick={() => void retry()}
            >
              {view.retrying ? t("peers.common.sending") : t("peers.common.tryAgain")}
            </button>
          )}
        </div>
      </div>
      {folderOpen && (
        <FolderPickerModal
          initialPath={cwd || undefined}
          title={t("peers.continue.folderTitle")}
          onPick={(path) => {
            setPickedCwd(path);
            setFolderOpen(null);
          }}
          onCancel={() => setFolderOpen(null)}
          returnFocusTo={folderOpen}
        />
      )}
    </div>,
    document.body,
  );
}

/** The new local session's strip (#2062): its first message came from another instance. Shown
 *  for a session this tab started with Continue here; it has no link back. */
export function StartedFromStrip({ sessionKey }: { sessionKey: string }) {
  const t = useT();
  const owner = startedFrom.get(sessionKey);
  if (!owner) return null;
  return (
    <div className={styles.startedFrom} role="note" data-testid="started-from">
      <PeerBadge name={owner} />
      <span>{rich(t("peers.continue.startedFrom", protect({ owner })), [(s) => <b>{s}</b>])}</span>
    </div>
  );
}
