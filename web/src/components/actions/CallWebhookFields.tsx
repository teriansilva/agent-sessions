/** "Call a webhook" in the wizard's What step (#2248 P2): the https address, whether it may reach a
 *  private network address, and the JSON body's fields — each a fixed value or, on a webhook from
 *  the list, a typed value from the delivery. A delivery never changes the address.
 *
 *  `DestinationSecretOnce` shows the signing secret from the ONE answer that made it (a save that
 *  gave the destination its first secret, or "Make a new secret"). Its parent holds it in component
 *  state only — never in storage, router state or a cache — and the server can't show it twice. */
import { useRef } from "react";

import { useBrand } from "../../app/brand";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";

import {
  BODY_FIELDS_MAX,
  MAPPED_TYPE_WORDS,
  type BodyFieldDraft,
  type EditorForm,
} from "../../lib/automations";
import type { MappedType } from "../../types/automations";
import type { ShapeField } from "../../types/webhooks";
import styles from "../automations/automations.module.css";
import { Seg } from "../automations/wizard/bits";
import w from "../automations/wizard/wizard.module.css";
import { CopyNote } from "../webhooks/WebhookBits";
import { useCopy } from "../webhooks/useCopy";

export function CallWebhookFields({
  form,
  update,
  f,
  listHook,
  shape,
  saved,
  onNewSecret,
  newSecretBusy,
}: {
  form: EditorForm;
  update: (fn: (f: EditorForm) => EditorForm) => void;
  f: (name: string) => string;
  listHook: boolean;
  shape: ShapeField[];
  /** The SAVED automation's destination, when it calls one: whether its secret exists. */
  saved: { url: string; secret_set: boolean } | null;
  onNewSecret: (() => void) | null;
  newSecretBusy: boolean;
}) {
  const t = useT();
  const brand = useBrand();
  const setField = (i: number, patch: Partial<BodyFieldDraft>) =>
    update((x) => ({
      ...x,
      bodyFields: x.bodyFields.map((b, j) => (j === i ? { ...b, ...patch } : b)),
    }));
  return (
    <div className={styles.fields} data-testid="call-webhook-fields">
      <div className={`${styles.field} ${styles.full}`}>
        <label className={styles.label} htmlFor={f("destination")}>
          {t("actions.webhook.address")}
        </label>
        <input
          id={f("destination")}
          className={`${styles.control} ${styles.mono}`}
          type="url"
          inputMode="url"
          value={form.destination}
          placeholder={t("actions.example.webhookUrl")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          maxLength={2000}
          onChange={(e) => update((x) => ({ ...x, destination: e.target.value }))}
          data-testid="webhook-destination"
        />
        <p className={styles.hint}>{t("actions.webhook.addressHint")}</p>
      </div>
      <div className={`${styles.field} ${styles.full}`}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={form.allowPrivate}
            onChange={(e) => update((x) => ({ ...x, allowPrivate: e.target.checked }))}
            data-testid="webhook-allow-private"
          />
          {t("actions.webhook.allowPrivate")}
        </label>
        {form.allowPrivate && (
          <p className={`${styles.notice} ${styles.noticeWarn}`}>
            <strong>{t("actions.webhook.privateTitle")}</strong>
            <span>{t("actions.webhook.privateBody")}</span>
          </p>
        )}
      </div>
      {saved && (
        <div className={`${styles.field} ${styles.full}`} data-testid="webhook-secret-state">
          <p className={styles.hint}>
            {saved.url === form.destination.trim()
              ? saved.secret_set
                ? t("actions.webhook.secretSet", { product: brand.name })
                : t("actions.webhook.secretMissing")
              : t("actions.webhook.secretNew")}
          </p>
          {onNewSecret && saved.url === form.destination.trim() && (
            <button
              type="button"
              className={styles.ghost}
              onClick={onNewSecret}
              disabled={newSecretBusy}
              data-testid="webhook-new-secret"
            >
              {newSecretBusy ? t("actions.webhook.making") : t("actions.webhook.newSecret")}
            </button>
          )}
        </div>
      )}
      <div className={`${styles.field} ${styles.full}`}>
        <span className={styles.label}>{t("actions.webhook.fields")}</span>
        <datalist id={f("body-shape")}>
          {shape
            .filter((s) => !s.path.includes("[]") && s.type !== "list" && s.type !== "object")
            .map((s) => (
              <option key={s.path} value={s.path}>
                {s.type}
              </option>
            ))}
        </datalist>
        <div data-testid="webhook-fields">
          {form.bodyFields.map((b, i) => (
            <div key={i} className={w.valueRow} data-testid="webhook-field">
              <div className={w.valueHead}>
                <input
                  className={`${styles.control} ${styles.mono}`}
                  value={b.name}
                  placeholder={t("actions.webhook.namePlaceholder")}
                  aria-label={t("actions.webhook.fieldName", { n: String(i + 1) })}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={32}
                  onChange={(e) => setField(i, { name: e.target.value })}
                  data-testid="webhook-field-name"
                />
                {listHook && (
                  <Seg<"fixed" | "delivery">
                    label={t("actions.webhook.fieldSource", { n: String(i + 1) })}
                    value={b.map ? "delivery" : "fixed"}
                    onChange={(v) =>
                      setField(i, { map: v === "delivery" ? { path: "", type: "text", choices: [] } : null })
                    }
                    testId="webhook-field-source"
                    options={[
                      { value: "fixed", label: t("actions.fixedValue") },
                      { value: "delivery", label: t("actions.fromDelivery") },
                    ]}
                  />
                )}
                <button
                  type="button"
                  className={w.remove}
                  aria-label={t("actions.webhook.fieldRemove", { n: String(i + 1) })}
                  onClick={() => update((x) => ({ ...x, bodyFields: x.bodyFields.filter((_, j) => j !== i) }))}
                  data-testid="webhook-field-remove"
                >
                  ×
                </button>
              </div>
              {b.map && listHook ? (
                <div className={w.mapFields}>
                  <input
                    className={`${styles.control} ${styles.mono}`}
                    list={f("body-shape")}
                    value={b.map.path}
                    maxLength={160}
                    placeholder={t("actions.example.numberPath")}
                    aria-label={t("actions.webhook.fieldPath", { n: String(i + 1) })}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => setField(i, { map: { ...b.map!, path: e.target.value.trim() } })}
                    data-testid="webhook-field-path"
                  />
                  <select
                    className={styles.control}
                    value={b.map.type}
                    aria-label={t("actions.webhook.fieldType", { n: String(i + 1) })}
                    onChange={(e) => setField(i, { map: { ...b.map!, type: e.target.value as MappedType } })}
                    data-testid="webhook-field-type"
                  >
                    {(Object.keys(MAPPED_TYPE_WORDS) as MappedType[])
                      .filter((k) => k !== "choice")
                      .map((k) => (
                        <option key={k} value={k}>
                          {MAPPED_TYPE_WORDS[k]}
                        </option>
                      ))}
                  </select>
                </div>
              ) : (
                <input
                  className={styles.control}
                  value={b.value}
                  aria-label={t("actions.webhook.fieldValue", { n: String(i + 1) })}
                  maxLength={2000}
                  onChange={(e) => setField(i, { value: e.target.value })}
                  data-testid="webhook-field-value"
                />
              )}
            </div>
          ))}
        </div>
        <div className={w.actions}>
          <button
            type="button"
            className={styles.ghost}
            disabled={form.bodyFields.length >= BODY_FIELDS_MAX}
            onClick={() =>
              update((x) => ({ ...x, bodyFields: [...x.bodyFields, { name: "", value: "", map: null }] }))
            }
            data-testid="webhook-field-add"
          >
            {t("actions.webhook.addField")}
          </button>
        </div>
        <p className={styles.hint}>
          {rich(t("actions.webhook.bodyHint", protect({ shape: "{event, automation, run, sent_at, fields}" })), [
            (s) => <code>{s}</code>,
          ])}
        </p>
      </div>
    </div>
  );
}

/** The signing secret, from the one answer that made it. */
export function DestinationSecretOnce({ secret, onDone }: { secret: string; onDone: () => void }) {
  const t = useT();
  const brand = useBrand();
  const el = useRef<HTMLElement>(null);
  const [copied, copy] = useCopy();
  return (
    <div
      className={`${styles.notice} ${styles.noticeWarn} ${styles.more}`}
      role="status"
      data-testid="destination-secret"
    >
      <strong>{t("actions.webhook.onceTitle")}</strong>
      <span>
        {/* The header's name is the protocol's, the same in every language and brand. */}
        {rich(t("actions.webhook.onceBody", protect({ product: brand.name })), [
          (s) => <code>{s}</code>,
        ])}
      </span>
      <code ref={el} className={styles.hookSecret} data-testid="destination-secret-value">
        {secret}
      </code>
      <div className={styles.noticeRow}>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => void copy("secret", secret, el)}
          data-testid="destination-copy-secret"
        >
          {t("actions.webhook.copySecret")}
        </button>
        <button type="button" className={styles.primary} onClick={onDone} data-testid="destination-secret-done">
          {t("actions.webhook.done")}
        </button>
      </div>
      <CopyNote state={copied} what={{ secret: t("actions.webhook.secretWord") }} />
    </div>
  );
}
