import { useState } from "react";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  createdLabel,
  expiryChip,
  modeChip,
  openedLabel,
  shareSubject,
  type PublicShare,
} from "../../lib/shareFormat";
import dlg from "../HudDialog.module.css";
import { Switch } from "../hud/Controls";
import { GuardrailsField } from "./GuardrailsField";
import styles from "./Shares.module.css";

/** One live public link (#1404 P4), in the dialog's per-session list and in Settings → Sharing.
 *  Never the URL: the server returns that once, at creation. A link with no password is flagged,
 *  and so is a send link — the operator may make either ("label risk, don't police"). */
export function ShareRow({
  share,
  now,
  busy,
  onRevoke,
  showTitle = false,
  onGuardrailsSaved,
  testId,
  revokeTestId,
}: {
  share: PublicShare;
  now: number;
  busy: boolean;
  onRevoke: () => void;
  /** Settings lists every session's links, so each row names its session. */
  showTitle?: boolean;
  /** After the owner saved this link's guardrails (#2518): reload the list. */
  onGuardrailsSaved?: () => void;
  /** Test hooks for a list that names its own rows (a room's links, #2527 P5). */
  testId?: string;
  revokeTestId?: string;
}) {
  // Only a session link that can send messages has turns for guardrails to ride on (#2518). A
  // room link has neither guardrails nor calls of its own: the room's guardrails apply (#2527 P5).
  const t = useT();
  const guardable = share.mode === "send" && share.kind === "api";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<Said | null>(null);
  const guarded = Boolean(share.guardrails?.trim());
  // Calls (#2518 P3): the owner's switch, shown as saved until the save answers.
  const [calls, setCalls] = useState<boolean | null>(null);
  const callsOn = calls ?? Boolean(share.allow_calls);
  const [callsError, setCallsError] = useState<Said | null>(null);
  const [savingCalls, setSavingCalls] = useState(false);

  const toggleCalls = async (on: boolean) => {
    setCalls(on);
    setSavingCalls(true);
    setCallsError(null);
    try {
      const saved = await api.editShareCalls(share.share_id, on);
      setCalls(Boolean(saved.share.allow_calls));
      onGuardrailsSaved?.();
    } catch (e) {
      setCalls(null);
      setCallsError(e instanceof ApiError && e.message ? e.message : keep("sharing.row.callsFailed"));
    } finally {
      setSavingCalls(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      await api.editShareGuardrails(share.share_id, draft);
      setEditing(false);
      onGuardrailsSaved?.();
    } catch (e) {
      setSaveError(e instanceof ApiError && e.message ? e.message : keep("sharing.row.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className={styles.row} data-share-row={share.share_id} data-testid={testId}>
      {/* A listed link is live (#1574): the row's light says so; its words are in the meta line. */}
      <span className="hud-led up" aria-hidden="true" />
      <div className={styles.rowMain}>
        {showTitle && <span className={styles.rowTitle}>{shareSubject(share)}</span>}
        <span className={styles.chips}>
          <span className={`${styles.chip} ${styles.chipMode}`}>{modeChip(share.mode)}</span>
          {share.kind === "terminal" && <span className={styles.chip}>{t("sharing.chip.terminal")}</span>}
          {share.kind === "room" && <span className={styles.chip}>{t("sharing.chip.room")}</span>}
          <span className={share.has_password ? styles.chip : `${styles.chip} ${styles.chipWarn}`}>
            {share.has_password ? t("sharing.chip.password") : t("sharing.chip.noPassword")}
          </span>
          <span className={styles.chip}>{expiryChip(share.expires_at, now)}</span>
          {guardable && guarded && (
            <span className={styles.chip} data-testid="share-row-guarded">
              {t("sharing.chip.guardrails")}
            </span>
          )}
          {guardable && callsOn && (
            <span className={styles.chip} data-testid="share-row-calls-chip">
              {t("sharing.chip.calls")}
            </span>
          )}
        </span>
        <span className={styles.rowMeta}>
          {createdLabel(share.created_at)} · {openedLabel(share, now)}
        </span>
      </div>
      {guardable && (
        <span className={styles.rowCalls} title={t("sharing.calls.cost")}>
          <span className={styles.rowCallsLabel} aria-hidden="true">
            {t("sharing.row.calls")}
          </span>
          <Switch
            checked={callsOn}
            onChange={(on) => void toggleCalls(on)}
            label={
              showTitle && share.title
                ? t("sharing.row.allowCallsOn", { title: share.title })
                : t("sharing.calls.allow")
            }
            disabled={busy || savingCalls}
            testId="share-row-calls"
          />
        </span>
      )}
      {guardable && !editing && (
        <button
          type="button"
          className={styles.rowAction}
          disabled={busy}
          aria-label={
            showTitle && share.title
              ? t("sharing.row.editGuardrailsFor", { title: share.title })
              : t("sharing.row.editGuardrails")
          }
          onClick={() => {
            setDraft(share.guardrails ?? "");
            setSaveError(null);
            setEditing(true);
          }}
          data-testid="share-row-guardrails"
        >
          {t("sharing.row.guardrails")}
        </button>
      )}
      <button
        type="button"
        className={styles.revoke}
        disabled={busy}
        aria-label={
          showTitle && share.title
            ? t("sharing.row.revokeTo", { mode: modeChip(share.mode).toLowerCase(), title: share.title })
            : t("sharing.row.revokeAria", { mode: modeChip(share.mode).toLowerCase() })
        }
        onClick={onRevoke}
        data-testid={revokeTestId}
      >
        {busy ? t("sharing.revoking") : t("sharing.revoke")}
      </button>
      {callsError && (
        <p className={`${dlg.error} ${styles.rowEdit}`} role="alert">
          {said(t, callsError)}
        </p>
      )}
      {editing && (
        <div className={styles.rowEdit}>
          <GuardrailsField
            value={draft}
            onChange={setDraft}
            audience={t("sharing.guardrails.visitors")}
            disabled={saving}
          />
          <p className={styles.help}>{t("sharing.row.savedHelp")}</p>
          {saveError && (
            <p className={dlg.error} role="alert">
              {said(t, saveError)}
            </p>
          )}
          <div className={dlg.actions}>
            <button type="button" className={dlg.cancel} disabled={saving} onClick={() => setEditing(false)}>
              {t("sharing.cancel")}
            </button>
            <button
              type="button"
              className={dlg.go}
              disabled={saving}
              onClick={() => void save()}
              data-testid="share-guardrails-save"
            >
              {saving ? t("sharing.saving") : t("sharing.row.save")}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}
