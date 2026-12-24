import { X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { ApiError, api } from "../../lib/api";
import { blockMarkup } from "../../lib/blockMarkup";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { NeedsYouDetails } from "../../types/api";
import dlg from "../HudDialog.module.css";
import { useFocusContainment } from "../pulse/useModalDrawer";
import s from "./AskHome.module.css";
import { optionLabel, sessionRoute, TEXT_VERBS } from "./needsYouLabels";
import { useHoldFocusWhileBusy } from "../templates/useHoldFocusWhileBusy";

/** ⓘ on a NEEDS YOU row (#1086): the session's last words, its screen, exactly what approving
 *  does — and, for a text decision, the orchestrator's suggested message AS the action, editable.
 *
 *  Read-only until the operator acts, and it NEVER mounts a terminal: the screen comes from the
 *  server's ring read, so opening this cannot attach a viewer and make Approve refuse (#1049).
 *  One action per Approve — a choice sends its digit, a text decision sends the text left in the
 *  box; nothing is ever queued behind another action. Every agent string is rendered as text. */
export function NeedsYouDetailsDialog({
  sessionId,
  shownReportId = null,
  onClose,
  onChanged,
}: {
  sessionId: string;
  /** The agent's report the LIST ROW displayed (#1882). A Dismiss here names that one — never a
   *  report fetched later that this dialog does not show. */
  shownReportId?: string | null;
  onClose: () => void;
  /** Something was decided: the list should re-read. */
  onChanged: () => void;
}) {
  const t = useT();
  const [d, setD] = useState<NeedsYouDetails | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  // After a 409 the evidence on screen is KNOWN to be stale (review 5188): it is marked so, and no
  // decision can be taken from it until a fresh read has succeeded.
  const [outdated, setOutdated] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusContainment({ active: true, panelRef: panel });

  const load = useCallback(async () => {
    try {
      const got = await api.needsYouDetails(sessionId);
      setLoadError(null);
      setOutdated(false);
      setD(got);
      setText(got.action?.suggested_text ?? "");
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : keep("needsYou.details.readFailed"));
    }
  }, [sessionId]);

  // The mount read, inlined so no state is set synchronously in the effect; `load` above is the
  // event-driven re-read after a 409. `live` drops an answer that lands after the dialog closed.
  useEffect(() => {
    let live = true;
    api
      .needsYouDetails(sessionId)
      .then((got) => {
        if (!live) return;
        setLoadError(null);
        setD(got);
        setText(got.action?.suggested_text ?? "");
      })
      .catch((e: unknown) => {
        if (live) setLoadError(e instanceof Error ? e.message : keep("needsYou.details.readFailed"));
      });
    closeRef.current?.focus();
    return () => {
      live = false;
    };
  }, [sessionId]);

  // While a decision is IN FLIGHT the dialog cannot be dismissed (review 5184): its completion
  // would otherwise land after the operator had moved on — closing whatever dialog they had open
  // by then and dropping its draft. The parent fences too (it only closes THIS session's dialog).
  const busyRef = useRef(false);
  const dismiss = useCallback(() => {
    if (!busyRef.current) onClose();
  }, [onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dismiss();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [dismiss]);

  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn();
      onChanged();
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // Shown once the fresh read has landed; until then the out-of-date banner speaks.
        setError(keep("needsYou.details.movedOn"));
        setOutdated(true);
        void load(); // show the CURRENT screen, never act on a frozen one
      } else {
        setError(e instanceof Error ? e.message : keep("needsYou.row.failed"));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  // No decision from evidence known to be stale — only after a fresh read.
  const action = outdated ? null : (d?.action ?? null);
  const isText = Boolean(action?.editable && TEXT_VERBS.has(action.verb));
  const isChoose = action?.verb === "choose" && typeof action.option === "number";
  // An escalation at a numbered menu: its options, answered through `/choose` (#1060).
  const escalatedMenu =
    action && !action.can_approve && action.menu && action.menu.options.length
      ? action.menu
      : null;
  // The screen is shown only where it is evidence the last words don't carry (#1169): a numbered
  // menu or permission prompt (what is being approved lives only on screen), or a session with no
  // last words yet. Otherwise it repeats the final message plus the agent's own input box and
  // status chrome — for every engine, so this is decided on the payload, never the engine.
  const showScreen = !d?.last_words || Boolean(d?.menu) || isChoose || Boolean(action?.menu);
  const titleId = "needs-you-details-title";

  // While the request runs its controls are disabled: the dialog itself holds focus (#1560).
  useHoldFocusWhileBusy(panel, busy);
  return createPortal(
    // `data-modal-inside` (#1294, Hermes on #1296): this dialog can be opened from the Ask
    // drawer, which is a modal on a phone, and it is portalled to <body> — so without the marker a
    // press on this backdrop read as "outside the drawer" and one tap closed both. A press here
    // belongs to THIS dialog; `useModalDrawer` skips surfaces that declare themselves inside.
    <div className={dlg.backdrop} onMouseDown={dismiss} data-modal-inside="">
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
        className={`${dlg.dialog} ${s.details}`}
        onMouseDown={(e) => e.stopPropagation()}
        data-testid="needs-you-dialog"
      >
        <div className={dlg.head}>
          <span id={titleId} className={dlg.tag}>
            {d?.title || t("needsYou.details.title")}
          </span>
          <button
            ref={closeRef}
            type="button"
            className={dlg.close}
            onClick={dismiss}
            disabled={busy}
            aria-label={t("needsYou.details.close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {loadError && !d ? (
          <p className={dlg.error} role="alert">
            {said(t, loadError)}
          </p>
        ) : !d ? (
          <p className={dlg.muted}>{t("needsYou.details.reading")}</p>
        ) : (
          <>
            <p className={dlg.from}>
              <span className={dlg.fromLabel}>
                {d.engine}
                {d.project.name ? ` · ${d.project.name}` : ""} //
              </span>
            </p>
            {d.last_words ? (
              <>
                <div className={s.lab}>{t("needsYou.details.lastWords")}</div>
                <div className={`${s.quote} ${s.md}`} data-testid="needs-you-last-words">
                  {blockMarkup(d.last_words)}
                </div>
              </>
            ) : null}
            {outdated ? (
              <p className={dlg.error} role="alert" data-testid="needs-you-outdated">
                {loadError
                  ? t("needsYou.details.outdatedUnread")
                  : t("needsYou.details.outdatedReading")}{" "}
                {loadError ? (
                  <button type="button" className={s.btn} onClick={() => void load()}>
                    {t("needsYou.common.retry")}
                  </button>
                ) : null}
              </p>
            ) : null}
            {showScreen ? (
              <>
                <div className={s.lab}>
                  {outdated
                    ? t("needsYou.details.screenBefore")
                    : t("needsYou.details.screenNow")}
                </div>
                <pre className={s.screen} data-testid="needs-you-screen">
                  {d.screen || t("needsYou.details.screenEmpty")}
                </pre>
              </>
            ) : null}

            {isChoose ? (
              <>
                <div className={s.lab}>{t("needsYou.details.whatApproving")}</div>
                <div className={s.approve}>
                  {optionLabel(action!.menu ?? d.menu, action!.option)
                    ? rich(
                        t(
                          "needsYou.details.selectsLabel",
                          protect({
                            n: String(action!.option),
                            label: optionLabel(action!.menu ?? d.menu, action!.option),
                          }),
                        ),
                        [(x) => <b>{x}</b>],
                      )
                    : rich(t("needsYou.details.selects", { n: String(action!.option) }), [(x) => <b>{x}</b>])}
                  <div className={s.bytes}>
                    {rich(t("needsYou.details.sendsChoice", { n: String(action!.option) }), [
                      (x) => <code>{x}</code>,
                      (x) => <code>{x}</code>,
                    ])}
                  </div>
                </div>
              </>
            ) : null}

            {isText ? (
              <>
                <label className={s.lab} htmlFor="needs-you-text">
                  {t("needsYou.details.suggests")}
                </label>
                <textarea
                  id="needs-you-text"
                  className={s.textarea}
                  value={text}
                  readOnly={busy}
                  maxLength={4000}
                  onChange={(e) => setText(e.target.value)}
                  data-testid="needs-you-text"
                />
                <div className={s.bytes}>
                  {rich(t("needsYou.details.sendsText"), [(x) => <code>{x}</code>])}
                </div>
              </>
            ) : null}

            {escalatedMenu ? (
              <>
                <div className={s.lab}>{escalatedMenu.question || t("needsYou.details.chooseAnswer")}</div>
                <div className={s.options}>
                  {escalatedMenu.options.map((o) => (
                    <button
                      key={o.n}
                      type="button"
                      className={s.btn}
                      disabled={busy}
                      onClick={() =>
                        void act(() => api.chooseAction(action!.id, o.n, o.label))
                      }
                    >
                      {o.n}. {o.label}
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            {!action && !outdated ? (
              <p className={dlg.help}>
                {t("needsYou.details.notApprovable", {
                  reason: d.reason || t("needsYou.details.openToAnswer"),
                })}
              </p>
            ) : null}

            {error && !outdated ? (
              <p className={dlg.error} role="alert" data-testid="needs-you-error">
                {said(t, error)}
              </p>
            ) : null}

            <div className={s.foot}>
              <Link className={s.btn} to={sessionRoute(d.id)} onClick={dismiss}>
                {t("needsYou.row.openSession")}
              </Link>
              <button
                type="button"
                className={s.quiet}
                disabled={busy || outdated}
                onClick={() =>
                  void act(() =>
                    api.needsYouDismiss(d.id, action?.id, {
                      actionIds: action ? [action.id] : [],
                      reportId: shownReportId,
                    }),
                  )
                }
                data-testid="needs-you-dismiss"
              >
                {/* With a decision this REJECTS it (and hides the row); without one it only hides
                    what is on screen now, until the screen changes — never ends a report. */}
                {action ? t("needsYou.details.dismiss") : t("needsYou.details.hide")}
              </button>
              <span className={s.sp} />
              {isChoose && action!.can_approve ? (
                <button
                  type="button"
                  className={s.primary}
                  disabled={busy}
                  onClick={() => void act(() => api.approveAction(action!.id))}
                  data-testid="needs-you-dialog-approve"
                >
                  {t("needsYou.approve.option", { n: String(action!.option) })}
                </button>
              ) : null}
              {isText && action!.can_approve ? (
                <button
                  type="button"
                  className={s.primary}
                  disabled={busy || !text.trim()}
                  onClick={() =>
                    void act(() =>
                      api.approveAction(
                        action!.id,
                        text === (action!.suggested_text ?? "") ? undefined : text,
                      ),
                    )
                  }
                  data-testid="needs-you-dialog-approve"
                >
                  {t("needsYou.approve.send")}
                </button>
              ) : null}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
