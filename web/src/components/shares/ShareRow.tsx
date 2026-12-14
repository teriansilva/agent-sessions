import { useState } from "react";
import { ApiError, api } from "../../lib/api";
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
import { CALLS_COST } from "./CallsSwitch";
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
  const guardable = share.mode === "send" && share.kind === "api";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const guarded = Boolean(share.guardrails?.trim());
  // Calls (#2518 P3): the owner's switch, shown as saved until the save answers.
  const [calls, setCalls] = useState<boolean | null>(null);
  const callsOn = calls ?? Boolean(share.allow_calls);
  const [callsError, setCallsError] = useState<string | null>(null);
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
      setCallsError(e instanceof ApiError && e.message ? e.message : "Couldn’t change calls for this link.");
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
      setSaveError(e instanceof ApiError && e.message ? e.message : "Couldn’t save the guardrails.");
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
          {share.kind === "terminal" && <span className={styles.chip}>TERMINAL</span>}
          {share.kind === "room" && <span className={styles.chip}>ROOM</span>}
          <span className={share.has_password ? styles.chip : `${styles.chip} ${styles.chipWarn}`}>
            {share.has_password ? "PASSWORD" : "NO PASSWORD"}
          </span>
          <span className={styles.chip}>{expiryChip(share.expires_at, now)}</span>
          {guardable && guarded && (
            <span className={styles.chip} data-testid="share-row-guarded">
              GUARDRAILS
            </span>
          )}
          {guardable && callsOn && (
            <span className={styles.chip} data-testid="share-row-calls-chip">
              CALLS
            </span>
          )}
        </span>
        <span className={styles.rowMeta}>
          {createdLabel(share.created_at)} · {openedLabel(share, now)}
        </span>
      </div>
      {guardable && (
        <span className={styles.rowCalls} title={CALLS_COST}>
          <span className={styles.rowCallsLabel} aria-hidden="true">
            Calls
          </span>
          <Switch
            checked={callsOn}
            onChange={(on) => void toggleCalls(on)}
            label={`Allow calls${showTitle && share.title ? ` on ${share.title}` : ""}`}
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
          aria-label={`Edit guardrails${showTitle && share.title ? ` for ${share.title}` : ""}`}
          onClick={() => {
            setDraft(share.guardrails ?? "");
            setSaveError(null);
            setEditing(true);
          }}
          data-testid="share-row-guardrails"
        >
          Guardrails
        </button>
      )}
      <button
        type="button"
        className={styles.revoke}
        disabled={busy}
        aria-label={`Revoke ${modeChip(share.mode).toLowerCase()} link${showTitle && share.title ? ` to ${share.title}` : ""}`}
        onClick={onRevoke}
        data-testid={revokeTestId}
      >
        {busy ? "Revoking…" : "Revoke"}
      </button>
      {callsError && (
        <p className={`${dlg.error} ${styles.rowEdit}`} role="alert">
          {callsError}
        </p>
      )}
      {editing && (
        <div className={styles.rowEdit}>
          <GuardrailsField value={draft} onChange={setDraft} audience="visitors" disabled={saving} />
          <p className={styles.help}>New messages from visitors use the saved guardrails.</p>
          {saveError && (
            <p className={dlg.error} role="alert">
              {saveError}
            </p>
          )}
          <div className={dlg.actions}>
            <button type="button" className={dlg.cancel} disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button
              type="button"
              className={dlg.go}
              disabled={saving}
              onClick={() => void save()}
              data-testid="share-guardrails-save"
            >
              {saving ? "Saving…" : "Save guardrails"}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}
