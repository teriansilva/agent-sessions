import { Check, ChevronDown, MonitorPlay, X } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api, ApiError } from "../../lib/api";
import { useConfig } from "../../app/config";
import { announceActionResolved } from "../../lib/actionEvents";
import { engineBadge, relTime } from "../../lib/format";
import type { EvidenceKind, OrchestratorAction } from "../../types/api";
import styles from "./Orchestrator.module.css";
import d from "./direction.module.css";
import { DraftDirection } from "./DraftDirection";
import { draftView } from "./draftDirection";
import { SupervisorNudge } from "./SupervisorNudge";
import { MenuOptions } from "./MenuOptions";
import { nudgeView } from "./supervisorNudge";
import {
  DELIVERING_FALLBACK,
  escalationSuffix,
  isEscalation,
  sessionPath,
} from "../../lib/orchestratorAction";
import { useEngineRoster } from "../../app/engineRoster";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

/** Status colour is load-bearing (docs/design.md): amber `degraded` means "needs a decision",
 *  red `down` is reserved for genuine failure. An escalation is NOT an incident. */
function toneOf(a: OrchestratorAction): string {
  if (a.state === "failed" || a.state === "indeterminate")
    return styles.toneDown;
  if (isEscalation(a.state) || a.state === "proposed")
    return styles.toneDegraded;
  if (a.state === "delivered" || a.state === "approved") return styles.toneUp;
  return styles.toneIdle;
}

/** Server-pulled evidence, fetched on expand and never cached — the operator must always read
 *  the CURRENT screen, not the one the pass happened to see. The model never supplies this
 *  text; it only names a `kind`, because a model that can quote a screen can invent one. */
function EvidenceBlock({
  sessionId,
  kind,
  trailing,
}: {
  sessionId: string;
  kind: EvidenceKind;
  /** Rendered beside the disclosure's HEAD, not below it (#781) — the decision controls share
   *  that row so they cost no extra line. Kept out of the body's way on purpose: an expanded
   *  recap needs the full column width. */
  trailing?: React.ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  // Monotonic id of the CURRENT open. Every fetch is stamped with the open it belongs to, and
  // a reply from a superseded open is discarded. Without this, close-then-reopen while the
  // first request is still in flight lets that first (now stale) snapshot populate the
  // reopened panel — the operator then judges a screen the session has already left.
  const openSeq = useRef(0);

  const load = useCallback(
    async (seq: number) => {
      setLoading(true);
      setFailed(false);
      try {
        const e = await api.evidence(sessionId, kind);
        if (openSeq.current !== seq) return; // superseded by a newer open
        setText(e.available ? e.text : "");
      } catch {
        if (openSeq.current === seq) setFailed(true);
      } finally {
        if (openSeq.current === seq) setLoading(false);
      }
    },
    [sessionId, kind],
  );

  const toggle = useCallback(() => {
    const next = !open;
    setOpen(next);
    if (next) {
      // Re-fetch on EVERY open, and unconditionally — gating on `loading` would skip the
      // request for this open whenever a previous one were still pending, which is exactly
      // the race that leaves a stale screen on screen.
      const seq = openSeq.current + 1;
      openSeq.current = seq;
      setText(null);
      void load(seq);
    } else {
      // Closing invalidates any in-flight reply, so it can't land in a later open.
      openSeq.current += 1;
    }
  }, [open, load]);

  if (kind === "none") return null;
  const label =
    kind === "screen"
      ? t("missions.actionRow.evidence.screen")
      : kind === "recap"
        ? t("missions.actionRow.evidence.recap")
        : t("missions.actionRow.evidence.transcript");
  const aria =
    kind === "screen"
      ? open
        ? t("missions.actionRow.evidence.screenHide")
        : t("missions.actionRow.evidence.screenShow")
      : kind === "recap"
        ? open
          ? t("missions.actionRow.evidence.recapHide")
          : t("missions.actionRow.evidence.recapShow")
        : open
          ? t("missions.actionRow.evidence.transcriptHide")
          : t("missions.actionRow.evidence.transcriptShow");
  return (
    <div className={styles.evd}>
      <div className={styles.evdHeadRow}>
        <button
          type="button"
          className={styles.evdHead}
          onClick={toggle}
          aria-expanded={open}
          aria-label={aria}
        >
          <MonitorPlay size={11} aria-hidden="true" />
          {label}
          <ChevronDown
            size={11}
            className={open ? styles.chevOpen : undefined}
            aria-hidden="true"
          />
        </button>
        {trailing}
      </div>
      {open && (
        <div className={styles.evdBody}>
          {loading && (
            <span className={styles.muted}>{t("missions.actionRow.evidence.reading")}</span>
          )}
          {!loading && failed && (
            <span className={styles.muted}>
              {t("missions.actionRow.evidence.failed")}
            </span>
          )}
          {!loading && !failed && text === "" && (
            <span className={styles.muted}>
              {t("missions.actionRow.evidence.empty")}
            </span>
          )}
          {!loading && !failed && text ? (
            <pre className={styles.pre}>{text}</pre>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** One proposed/recorded action. All model-derived text (`rationale`, `answer`) renders as
 *  plain text via React's default escaping — never markup. */
export function ActionRow({
  action,
  onResolved,
  onNote,
  deliveringVerbs,
  embedded,
  onEditDraft,
}: {
  action: OrchestratorAction;
  onResolved?: (a: OrchestratorAction) => void;
  onNote?: (msg: string) => void;
  deliveringVerbs?: Set<string>;
  /** Rendered inside a session card, which already names the session. */
  embedded?: boolean;
  /** #983 P3: open an AI-drafted direction in its session's message box, under Context. Absent
   *  where there is no message box to open it in (the session pane), which withholds Edit rather
   *  than offering a dead control. */
  onEditDraft?: (a: OrchestratorAction) => void;
}) {
  // Re-render when the engine roster lands or changes (#853 P4): this renders agent names,
  // badges or colours, which come from the roster, not from a client-side list.
  useEngineRoster();
  const t = useT();
  const delivering = (deliveringVerbs ?? DELIVERING_FALLBACK).has(action.verb);
  const [busy, setBusy] = useState<"" | "approve" | "reject">("");
  const [note, setNote] = useState<Said | null>(null);
  // THE OPT-IN (#983 P4), read here rather than threaded in from each host: both surfaces that
  // render a draft card — the mission console and the session pane — need the same answer, and
  // `ConfigCtx` already holds it. A hook, so it sits with the others and above every branch.
  const automationConfig = useConfig();
  const orch = automationConfig?.automation?.version === 1
    ? automationConfig.automation.mission
    : undefined;
  // WHICH CONTROLS ARE OFFERED IS THE SERVER'S ANSWER, not ours (#852/#840 §16).
  //
  // This used to derive it from `state`, treating `proposed` and `approved` alike — so an
  // `approved` action rendered **Approve**, a tap the backend refuses because approving again is
  // a no-op. `claimed` is live rather than terminal and must offer nothing at all. The server
  // computes all of that once in `project_for_operator`; re-deriving it here is exactly the
  // drift that contract exists to end.
  //
  // The fallback reproduces the OLD behaviour verbatim for a response written before the fields
  // existed. It is deliberately not a guess at the new one: a surface that invents a projection
  // is the thing being removed.
  const legacyWaiting =
    action.state === "proposed" || action.state === "approved";
  const serverProjected =
    action.can_approve !== undefined || action.can_reject !== undefined;
  // Approve still requires something to DELIVER — that is a property of the verb, not of the
  // action's state, so it stays here.
  //
  // It is NOT, however, what decides Approve on an escalated row, and believing that it was is
  // how an invalid control shipped. "An escalated row has no delivering verb" is false: the
  // orchestrator also escalates a yolo action that fell below `confidence_min`, and that one
  // keeps its real verb (`continue`), so `delivering` is true and the button rendered — for an
  // action `actuator.deliver` then refused with 409.
  //
  // The server's `can_approve` is the gate, and it is gated on `CLAIMABLE_STATES`. Since #877
  // that set contains `escalated_low_confidence` and still excludes plain `escalated`, so the
  // low-confidence row now legitimately offers Approve and the model's question still does not
  // — decided once on the server, never re-derived from a state name here.
  // AN API SESSION'S WAITING REQUESTS (#1900): one card per session, decided in its conversation.
  // Nothing on it is approvable, whatever the projection says; Dismiss stays.
  const apiPending = action.escalation_reason === "api_pending";
  const approvable =
    !apiPending &&
    delivering &&
    (serverProjected ? !!action.can_approve : legacyWaiting);
  const rejectable = serverProjected
    ? !!action.can_reject
    : legacyWaiting || isEscalation(action.state);
  const escSuffix = escalationSuffix(action);
  /** An escalation with nothing to approve — the model's question. The one place the two roads
   *  into an escalation are meant to look different to the operator (#877). */
  const dismissOnly = isEscalation(action.state) && !approvable;

  const act = useCallback(
    async (which: "approve" | "reject") => {
      if (busy) return;
      setBusy(which);
      setNote(null);
      try {
        const r =
          which === "approve"
            ? await api.approveAction(action.id)
            : await api.rejectAction(action.id);
        onResolved?.(r);
      } catch (e) {
        // 409 is the compare-and-execute verdict, not a bug: the session moved on between the
        // proposal and the tap, so nothing was written. Say that plainly.
        if (e instanceof ApiError && e.status === 409) {
          // The server has ALREADY settled this record (stale/expired/claimed) — the 409 is
          // its verdict, not a transient error. Leaving the row actionable meant every retry
          // returned 409 again until a page refresh, so fold the settled record through the
          // normal resolve path when the server sent one.
          // Consuming the settled record REMOVES this row from pending — which is right, but
          // it takes the inline note with it. Raise the explanation to the panel so the
          // operator sees why an action they just clicked vanished.
          const msg = keep("missions.actionRow.notSent", { reason: e.message });
          // Only fold the body in when it actually IS a settled record. A 409 may carry just
          // `{detail}` — treating that as an action pushed a malformed row into the feed and
          // left the real one in place, because the filter matched on an `id` that wasn't
          // there. Shape-check, then choose where the explanation goes: the panel when the row
          // is about to disappear, the row itself when it stays.
          const rec = e.record as Partial<OrchestratorAction> | undefined;
          if (rec?.id && rec?.state) {
            // The host keeps the words it is handed (`onNote` is a string contract, pinned by
            // ActionRow.test's host), so it gets them in the language of this moment.
            onNote?.(said(t, msg));
            onResolved?.(rec as OrchestratorAction);
            // A 409 IS a resolution: the server has already settled this action terminally and
            // retired its bell row. The api client only announces on the fulfilled path, so
            // without this the badge keeps counting an alert the server has already dropped
            // until the next 60s poll. Announced here rather than in `api` because this is
            // where the record is shape-checked — a 409 carrying only `{detail}` is not a
            // resolution and must not fire it.
            announceActionResolved(rec);
          } else {
            setNote(msg);
          }
        } else {
          setNote(keep("missions.actionRow.failed"));
        }
      } finally {
        setBusy("");
      }
    },
    [action.id, busy, onResolved, onNote, t],
  );

  // A Pulse card is itself an `<li>`, so an embedded row nested one list item inside another —
  // `<ul><li class="card"><li class="act">…` — which is invalid, and exposes the action to
  // assistive technology as a second list item with no list. The standalone queue still IS a
  // list, so the element depends on where the row is rendered, not on how it looks.
  const Root = embedded ? "div" : "li";

  // The decision controls. Embedded they ride the evidence disclosure's head row so they cost no
  // extra line (#781); standalone they keep their own row under the evidence block.
  const controls = (approvable || rejectable) && (
    <div className={styles.btns}>
      {approvable && (
        <button
          type="button"
          className={styles.approve}
          disabled={!!busy}
          onClick={() => void act("approve")}
        >
          <Check size={13} aria-hidden="true" />
          {busy === "approve" ? t("missions.actionRow.sending") : t("missions.actionRow.approve")}
        </button>
      )}
      {rejectable && (
        <button
          type="button"
          className={styles.reject}
          disabled={!!busy}
          // "Dismiss" is for an escalation with NOTHING TO APPROVE — the model's own question,
          // where declining is the only move. Both halves are needed: a proposed action with a
          // non-deliverable verb is not an escalation and calling it one mislabels the control,
          // while a low-confidence escalation stands beside a real Approve and "dismiss" would
          // understate what rejecting it does. Derived from the projection rather than from a
          // state name, so a third kind of escalation is labelled correctly without a change
          // here (#877).
          aria-label={
            dismissOnly ? t("missions.actionRow.dismissAria") : t("missions.actionRow.rejectAria")
          }
          onClick={() => void act("reject")}
        >
          <X size={13} aria-hidden="true" />
          {/* The word appears only when this is the row's ONLY control: beside the evidence
              disclosure a bare ✕ reads as "close that panel" rather than "settle this".
              Wherever Approve stands next to it the pairing already says what it does, so the
              glyph stays on its own — which is now also true of a low-confidence escalation. */}
          {dismissOnly && t("missions.actionRow.dismiss")}
        </button>
      )}
    </div>
  );
  // Embedded, the card owns the footer (#781). This one repeated the session link the card already
  // had and put a second clock (the action's age) beside the card's own — two footers for one
  // session. The action's `state` is not dropped: the card folds it into its single footer, which
  // already existed, so the merge costs no vertical space.
  const footer = !embedded && (
    <div className={styles.actFoot}>
      {/* The feed no longer groups by project (#754), so the row has to say which one it is.
          Suppressed when embedded: a session card already names its project in its own footer,
          and repeating it there is noise. */}
      {action.project && <span className={styles.proj}>{action.project}</span>}
      <span className={styles.state}>{action.state}</span>
      {/* The feed is one row per session (#774). Say what was folded in, so a collapsed row is
          visibly a summary rather than looking like the only thing that happened. */}
      {(action.repeats ?? 1) > 1 && (
        <span
          className={styles.repeats}
          title={t("missions.actionRow.repeats", { n: action.repeats })}
        >
          ×{action.repeats}
        </span>
      )}
      <span className={styles.age}>{relTime(action.ts)}</span>
      <Link className={styles.jump} to={sessionPath(action)}>
        {t("missions.actionRow.openSession")}
      </Link>
    </div>
  );

  // A SUPERVISOR NUDGE shows the exact text it will type (#983 P2). Same requests, frame and footer;
  // the body is the nudge's, because the decision being asked for is about that text rather than
  // about the model's sentence. Whether it can still be sent is the server's `render_status`.
  // AN AI-DRAFTED DIRECTION (#983 P3). Send as written is the server's `can_approve` and nothing
  // else: no legacy fallback, because drafts postdate the projection, and no verb set, because the
  // console renders these rows without one.
  const draft = draftView(action, {
    approvable: action.can_approve === true,
    rejectable,
    editable: !!onEditDraft,
    // While the mode is on the card must stop promising "never sent on its own" (#983 P4).
    auto: orch
      ? {
          on: orch.auto_ai_directions,
          threshold: orch.ai_direction_confidence_min,
        }
      : null,
  });
  if (draft) {
    return (
      <Root
        className={`${styles.act} ${toneOf(action)} ${embedded ? styles.actEmbedded : d.draftFrame}`}
        data-testid="draft-row"
      >
        <DraftDirection
          view={draft}
          busy={busy}
          boxed={!!embedded}
          onSend={() => void act("approve")}
          onEdit={() => onEditDraft?.(action)}
          onDismiss={() => void act("reject")}
        />
        {note && <p className={styles.stale}>{said(t, note)}</p>}
        {footer}
      </Root>
    );
  }

  const nudge = nudgeView(action, { approvable, rejectable });
  if (nudge) {
    return (
      <Root
        className={`${styles.act} ${nudge.sendable ? toneOf(action) : styles.toneIdle} ${embedded ? styles.actEmbedded : ""}`}
      >
        <SupervisorNudge
          view={nudge}
          busy={busy}
          onSend={() => void act("approve")}
          onDismiss={() => void act("reject")}
        />
        {note && <p className={styles.stale}>{said(t, note)}</p>}
        {footer}
      </Root>
    );
  }

  if (apiPending) {
    const pending = action.api_pending;
    const items = (pending?.items ?? []).slice(0, 3);
    const count = pending?.count ?? items.length;
    const more = count - items.length;
    const pane =
      typeof pending?.pane === "string" && pending.pane.startsWith("/s/")
        ? pending.pane
        : sessionPath(action);
    return (
      <Root
        className={`${styles.act} ${toneOf(action)} ${embedded ? styles.actEmbedded : ""}`}
        data-testid="api-pending-card"
      >
        <div className={styles.actTop}>
          <span className={`${styles.verb} ${styles.verbEsc}`}>
            {action.verb.toUpperCase()}
          </span>
          {!embedded && (
            <>
              <span className={styles.sname}>
                {action.title || action.session_id}
              </span>
              <span className={styles.eng} aria-hidden="true">
                {engineBadge(action.engine)}
              </span>
            </>
          )}
          {/* A count read off the session's structured state — not a confidence. */}
          <span className={`${styles.conf} ${styles.confPlain}`} data-testid="api-pending-count">
            {t("missions.actionRow.waiting", { n: count })}
          </span>
        </div>
        {action.rationale && <p className={styles.why}>{action.rationale}</p>}
        {items.length > 0 && (
          <ul className={styles.pend} data-testid="api-pending-items">
            {items.map((it) => (
              <li key={it.request_id} className={styles.pendItem}>
                <span className={styles.pendKind}>
                  {it.question ? t("missions.actionRow.question") : it.kind.toUpperCase()}
                </span>
                {it.question ? (
                  <span className={styles.pendLabel}>{it.label}</span>
                ) : (
                  <code className={styles.pendCode}>{it.label}</code>
                )}
              </li>
            ))}
          </ul>
        )}
        {more > 0 && (
          <span className={styles.pendMore} data-testid="api-pending-more">
            {t("missions.actionRow.more", { n: more })}
          </span>
        )}
        <Link
          className={styles.pendOpen}
          to={pane}
          aria-label={t("missions.actionRow.openConversationAria", { title: action.title || action.session_id })}
          data-testid="api-pending-open"
        >
          {t("missions.actionRow.openConversation")}
        </Link>
        {note && <p className={styles.stale}>{said(t, note)}</p>}
        {controls}
        {footer}
      </Root>
    );
  }

  // `none` renders no disclosure at all, so there would be no head row to ride.
  const inlineControls = embedded && action.evidence !== "none";

  return (
    <Root
      className={`${styles.act} ${toneOf(action)} ${embedded ? styles.actEmbedded : ""}`}
    >
      <div className={styles.actTop}>
        <span
          className={`${styles.verb} ${action.verb === "escalate" ? styles.verbEsc : ""}`}
        >
          {action.verb.toUpperCase()}
          {action.verb === "choose" && action.option !== undefined
            ? ` ${action.option}`
            : ""}
        </span>
        {/* The row carried its own identity because it used to stand alone in a queue. On a
            session card the card IS the identity, so repeating it renders the same title
            twice (#754). */}
        {!embedded && (
          <>
            <span className={styles.sname}>
              {action.title || action.session_id}
            </span>
            <span className={styles.eng} aria-hidden="true">
              {engineBadge(action.engine)}
            </span>
          </>
        )}
        {/* WHAT THE NUMBER IS CONFIDENCE IN (#1060). For an action the model chose to ESCALATE, the
            figure is how sure it is that the decision is the operator's — `DEFAULT_ORCH_PROMPT`
            defines confidence as "right AND safe", and the right action here is to ask. Printed as
            "conf 0.90 · needs your call" it read as confidence in an ANSWER, the opposite claim. The
            other reasons keep their shape: there the figure really is about a proposed action. */}
        {action.escalation_reason === "permission" && isEscalation(action.state) ? (
          // A PERMISSION DIALOG (#1213) is a fact read off the screen, not a model's judgement:
          // there is no confidence to print, only what it is.
          <span className={styles.conf}>{t("missions.actionRow.permissionPrompt")}</span>
        ) : action.escalation_reason === "model" && isEscalation(action.state) ? (
          <span
            className={styles.conf}
            aria-label={t("missions.actionRow.yourCallAria", { conf: action.confidence.toFixed(2) })}
            title={t("missions.actionRow.yourCallTitle")}
          >
            {t("missions.actionRow.yourCall", { conf: action.confidence.toFixed(2) })}
          </span>
        ) : (
          <span className={styles.conf}>
            {escSuffix
              ? t("missions.actionRow.confSuffix", { conf: action.confidence.toFixed(2), suffix: escSuffix })
              : t("missions.actionRow.conf", { conf: action.confidence.toFixed(2) })}
          </span>
        )}
      </div>
      {/* The permission card below says the same thing, structured — one telling is enough. */}
      {action.rationale && !action.observed_prompt?.permission && (
        <p className={styles.why}>{action.rationale}</p>
      )}
      {action.answer && <p className={styles.why}>{t("missions.actionRow.answer", { answer: action.answer })}</p>}
      {/* THE SESSION'S OWN MENU, answerable from here (#1060 Phase 3): only on the model's question,
          only when the server parsed a menu off the screen. The row's Dismiss stays beside it. */}
      {action.verb === "escalate" && isEscalation(action.state) ? (
        <MenuOptions action={action} onResolved={onResolved} onNote={onNote} />
      ) : null}
      {/* Evidence sits ABOVE the buttons on purpose: the operator should be able to see what
          the session is actually showing before they authorise typing into it. */}
      <EvidenceBlock
        sessionId={action.session_id}
        kind={action.evidence}
        trailing={inlineControls ? controls : undefined}
      />
      {note && <p className={styles.stale}>{said(t, note)}</p>}
      {!inlineControls && controls}
      {footer}
    </Root>
  );
}

/** Legacy grouping helper — the feed is one flat grid since #754. */
