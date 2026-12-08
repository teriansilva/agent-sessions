import { useState } from "react";
import { ApiError, api } from "../../lib/api";
import {
  createdLabel,
  expiryChip,
  modeChip,
  openedLabel,
  type PublicShare,
} from "../../lib/shareFormat";
import dlg from "../HudDialog.module.css";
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
}: {
  share: PublicShare;
  now: number;
  busy: boolean;
  onRevoke: () => void;
  /** Settings lists every session's links, so each row names its session. */
  showTitle?: boolean;
  /** After the owner saved this link's guardrails (#2518): reload the list. */
  onGuardrailsSaved?: () => void;
}) {
  // Only a link that can send messages has turns for guardrails to ride on (#2518).
  const guardable = share.mode === "send" && share.kind !== "terminal";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const guarded = Boolean(share.guardrails?.trim());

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
    <li className={styles.row} data-share-row={share.share_id}>
      {/* A listed link is live (#1574): the row's light says so; its words are in the meta line. */}
      <span className="hud-led up" aria-hidden="true" />
      <div className={styles.rowMain}>
        {showTitle && <span className={styles.rowTitle}>{share.title || share.session_key}</span>}
        <span className={styles.chips}>
          <span className={`${styles.chip} ${styles.chipMode}`}>{modeChip(share.mode)}</span>
          {share.kind === "terminal" && <span className={styles.chip}>TERMINAL</span>}
          <span className={share.has_password ? styles.chip : `${styles.chip} ${styles.chipWarn}`}>
            {share.has_password ? "PASSWORD" : "NO PASSWORD"}
          </span>
          <span className={styles.chip}>{expiryChip(share.expires_at, now)}</span>
          {guardable && guarded && (
            <span className={styles.chip} data-testid="share-row-guarded">
              GUARDRAILS
            </span>
          )}
        </span>
        <span className={styles.rowMeta}>
          {createdLabel(share.created_at)} · {openedLabel(share, now)}
        </span>
      </div>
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
      >
        {busy ? "Revoking…" : "Revoke"}
      </button>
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
