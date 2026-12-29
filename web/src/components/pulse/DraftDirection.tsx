/** An AI-drafted direction as a decision (#983 P3, D5 / B2 / B4).
 *
 *  Dashed and labelled AI-drafted, because the words are the model's. It names the objective, says
 *  why there is a draft at all, and shows the text in the same Will type block as a nudge,
 *  verbatim: what Send as written types. Send does not take focus on its own. Edit hands the text to
 *  its session's message box under Context, where it goes out as the operator's own message and
 *  replaces the draft.
 *  There is no state on this card in which it has been sent without a tap, because no such state
 *  exists. `ActionRow` owns the requests and the row frame. */
import { Pencil, Send, X } from "lucide-react";

import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import action from "../ui/actionButton.module.css";
import d from "./direction.module.css";
import type { DraftView } from "./draftDirection";

export function DraftDirection({
  view,
  busy,
  boxed,
  onSend,
  onEdit,
  onDismiss,
}: {
  view: DraftView;
  busy: "" | "approve" | "reject";
  /** Draw the dashed frame here. Where the host row has a frame of its own (the console), the host
   *  row is dashed instead; an embedded row has none, so the card carries it. */
  boxed?: boolean;
  onSend: () => void;
  onEdit: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <div
      className={boxed ? `${d.nudge} ${d.draftBox}` : d.nudge}
      role="group"
      aria-label={t("missionPlan.draft.aria", { objective: view.objective })}
      data-testid="draft-card"
    >
      <div className={d.head}>
        <span className={d.draftFlag}>
          <Pencil size={11} aria-hidden="true" />
          {t("missionPlan.draft.flag")}
        </span>
        <span className={d.objective} data-testid="draft-objective">
          {view.objective}
        </span>
        <span className={d.badge} data-testid="draft-waits">
          {view.autoThreshold === null
            ? t("missionPlan.draft.waits")
            : t("missionPlan.draft.autoAt", { threshold: view.autoThreshold.toFixed(2) })}
        </span>
      </div>
      <p className={d.why} data-testid="draft-lead">
        {t("missionPlan.draft.lead")}
      </p>
      <div>
        <div className={d.sectionLabel}>{t("missionPlan.draft.willType")}</div>
        <pre className={d.willType} data-testid="draft-text">
          {view.text}
        </pre>
      </div>
      {view.canSend || view.canEdit || view.canDismiss ? (
        <div className={d.btns}>
          {view.canSend ? (
            <button
              type="button"
              className={action.primary}
              disabled={!!busy}
              onClick={onSend}
              data-testid="draft-send"
            >
              <Send size={14} aria-hidden="true" />
              {busy === "approve" ? t("missionPlan.draft.sending") : t("missionPlan.draft.send")}
            </button>
          ) : null}
          {view.canEdit ? (
            <button
              type="button"
              className={action.ghost}
              disabled={!!busy}
              onClick={onEdit}
              data-testid="draft-edit"
            >
              <Pencil size={14} aria-hidden="true" />
              {t("missionPlan.draft.edit")}
            </button>
          ) : null}
          {view.canDismiss ? (
            <button
              type="button"
              className={action.ghost}
              disabled={!!busy}
              onClick={onDismiss}
              data-testid="draft-dismiss"
            >
              <X size={14} aria-hidden="true" />
              {t("missionPlan.draft.dismiss")}
            </button>
          ) : null}
        </div>
      ) : null}
      <p className={d.draftHint} data-testid="draft-hint">
        {/* THE COPY FOLLOWS THE PREF (#983 P4). With the opt-in off — the default — this is P3's
            sentence, unchanged. With it on, "never sent on its own" would be the most misleading
            line in the app, so the card says plainly what the operator turned on. */}
        {view.autoThreshold === null ? (
          t("missionPlan.draft.hintNever")
        ) : (
          rich(t("missionPlan.draft.hintAuto", protect({ threshold: view.autoThreshold.toFixed(2) })), [
            (x) => <b>{x}</b>,
          ])
        )}
        {view.canEdit ? (
          <>
            {" "}
            {rich(t("missionPlan.draft.hintEdit"), [(x) => <b>{x}</b>])}
          </>
        ) : null}
      </p>
    </div>
  );
}
