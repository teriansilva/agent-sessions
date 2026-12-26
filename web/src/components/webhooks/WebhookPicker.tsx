/** The automation editor's webhook picker (#2221 frame 3): a select of the webhooks an automation
 *  may pick, each with its last delivery, and "+ New webhook…" which opens the create flow. A
 *  legacy (#2202) webhook is never offered. A picked id that is no longer in the list stays shown,
 *  named as missing, so a save never silently changes the trigger. */
import { useT } from "../../lib/i18n/useT";
import { pickWords, pickableWebhooks } from "../../lib/webhooks";
import type { Webhook } from "../../types/webhooks";
import styles from "../automations/automations.module.css";

/** The select's value for "+ New webhook…": not an id the server mints (`[a-z0-9]`). */
const NEW_WEBHOOK_OPTION = "+new";

export function WebhookPicker({
  id,
  value,
  list,
  error,
  nowS,
  onPick,
  onNew,
}: {
  id: string;
  value: string;
  list: Webhook[] | null;
  error: string;
  nowS: number;
  onPick: (webhookId: string) => void;
  onNew: () => void;
}) {
  const t = useT();
  const options = pickableWebhooks(list);
  const known = options.some((w) => w.id === value);
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>
        {t("webhooks.picker.label")}
      </label>
      <select
        id={id}
        className={styles.control}
        value={value}
        disabled={list === null && !error}
        onChange={(e) => {
          if (e.target.value === NEW_WEBHOOK_OPTION) onNew();
          else onPick(e.target.value);
        }}
        data-testid="trigger-webhook"
      >
        <option value="">{list === null && !error ? t("webhooks.picker.loading") : t("webhooks.picker.choose")}</option>
        {options.map((w) => (
          <option key={w.id} value={w.id}>
            {pickWords(w, nowS)}
          </option>
        ))}
        {value && !known && list !== null && (
          <option value={value}>{t("webhooks.picker.gone", { id: value })}</option>
        )}
        <option value={NEW_WEBHOOK_OPTION}>{t("webhooks.picker.new")}</option>
      </select>
      {error ? (
        <p className={`${styles.hint} ${styles.wordDown}`} role="alert" data-testid="trigger-webhook-error">
          {t("webhooks.picker.readFailed", { error })}
        </p>
      ) : list !== null && options.length === 0 ? (
        <p className={styles.hint} data-testid="trigger-webhook-empty">
          {t("webhooks.picker.empty")}
        </p>
      ) : (
        <p className={styles.hint}>
          {t("webhooks.picker.hint")}
        </p>
      )}
    </div>
  );
}
