/** Shared pieces of Library → Webhooks (#2221): the secret shown once, and the read-only panel an
 *  automation shows for the webhook it picked.
 *
 *  **The secret is shown once.** `SecretOnce` renders the plaintext its parent got from the ONE
 *  answer that made it (create or rotate). The parent holds it in component state only — never in
 *  storage, router state or a cache, and never re-fetched: the server cannot show it twice. Leaving
 *  the page, or pressing Done, forgets it. */
import { useRef, type ReactNode, type RefObject } from "react";
import { Link } from "react-router-dom";

import { useBrand } from "../../app/brand";
import { whenWords } from "../../lib/automations";
import { useT } from "../../lib/i18n/useT";
import { webhookPath } from "../../lib/routes";
import {
  deliveryTone,
  lastDeliveryWords,
  unsignedWords,
  webhookAddress,
  webhookStatus,
} from "../../lib/webhooks";
import { Led } from "../automations/AutomationBits";
import styles from "../automations/automations.module.css";
import { useCopy, type CopyState } from "./useCopy";

/** What the last Copy did, as a status line. */
export function CopyNote({ state, what }: { state: CopyState; what: Record<string, string> }) {
  const t = useT();
  if (!state) return null;
  return (
    <span role="status" data-testid="webhook-copied">
      {state.ok
        ? t("webhooks.copy.ok", { what: what[state.which] ?? t("webhooks.copy.it") })
        : t("webhooks.copy.failed", {
            which: state.which,
            what: (what[state.which] ?? t("webhooks.copy.value")).toLowerCase(),
          })}
    </span>
  );
}

export function SecretOnce({
  secret,
  address,
  addressEl,
  previousUntil,
  nowS,
  onDone,
  children,
}: {
  secret: string;
  address: string;
  /** The on-screen address, selected for a manual copy when the clipboard is unavailable. */
  addressEl: RefObject<HTMLElement | null>;
  /** After a rotation: when the old secret stops verifying. */
  previousUntil?: number | null;
  nowS: number;
  onDone?: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  const brand = useBrand();
  const secretEl = useRef<HTMLElement>(null);
  const [copied, copy] = useCopy();
  return (
    <div
      className={`${styles.notice} ${styles.noticeWarn} ${styles.more}`}
      data-testid="webhook-secret"
    >
      <strong>{t("webhooks.once.title")}</strong>
      <span>
        {previousUntil != null
          ? t("webhooks.once.rotated", { when: whenWords(previousUntil, nowS) })
          : t("webhooks.once.made", { product: brand.name })}
      </span>
      <code ref={secretEl} className={styles.hookSecret} data-testid="webhook-secret-value">
        {secret}
      </code>
      <div className={styles.noticeRow}>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => void copy("secret", secret, secretEl)}
          data-testid="webhook-copy-secret"
        >
          {t("webhooks.once.copySecret")}
        </button>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => void copy("address", address, addressEl)}
          data-testid="webhook-copy-address-once"
        >
          {t("webhooks.common.copyAddress")}
        </button>
        {onDone && (
          <button
            type="button"
            className={styles.primary}
            onClick={onDone}
            data-testid="webhook-secret-done"
          >
            {t("webhooks.once.done")}
          </button>
        )}
      </div>
      <CopyNote
        state={copied}
        what={{ secret: t("webhooks.copy.secretWord"), address: t("webhooks.copy.addressWord") }}
      />
      {children}
    </div>
  );
}

/** The webhook an automation picked (#2221), read-only: its name, address and last delivery, with
 *  a link to its page. No secret controls — a shared webhook's secret is rotated on its own page,
 *  because rotating it here would change it for every automation that picked it. */
export function SharedWebhookPanel({
  id,
  name,
  path,
  lastDeliveryAt,
  lastEvent,
  lastNote,
  unsigned24h,
  nowS,
}: {
  id: string;
  name: string;
  path: string;
  lastDeliveryAt: number | null;
  lastEvent: string;
  lastNote: string;
  unsigned24h: number;
  nowS: number;
}) {
  const t = useT();
  const address = webhookAddress(path);
  const addressEl = useRef<HTMLElement>(null);
  const [copied, copy] = useCopy();
  const w = { last_delivery_at: lastDeliveryAt };
  return (
    <section className={styles.panel} aria-label={t("webhooks.panel.label", { name })} data-testid="shared-webhook-panel">
      <div className={styles.hookHead}>
        <h2 className={styles.panelTitle}>{t("webhooks.panel.title")}</h2>
        <span className={styles.hookTag} data-testid="webhook-status">
          {webhookStatus(w)}
        </span>
      </div>
      <dl className={styles.kv}>
        <dt>{t("webhooks.common.name")}</dt>
        <dd>
          <Link className={styles.link} to={webhookPath(id)} data-testid="shared-webhook-link">
            {name}
          </Link>
        </dd>
        <dt>{t("webhooks.common.address")}</dt>
        <dd>
          <code ref={addressEl} className={styles.hookValue} data-testid="webhook-url">
            {address}
          </code>
        </dd>
      </dl>
      <div className={`${styles.noticeRow} ${styles.more}`}>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => void copy("address", address, addressEl)}
          data-testid="webhook-copy-address"
        >
          {t("webhooks.common.copyAddress")}
        </button>
        <Link className={styles.ghost} to={webhookPath(id)} data-testid="shared-webhook-open">
          {t("webhooks.panel.open")}
        </Link>
      </div>
      <CopyNote state={copied} what={{ address: t("webhooks.copy.addressWord") }} />
      <h3 className={`${styles.hookSub} ${styles.more}`}>{t("webhooks.common.lastDelivery")}</h3>
      <p className={styles.hookLast} data-testid="webhook-last">
        <Led tone={deliveryTone(w)} />
        <span>
          {lastDeliveryAt == null
            ? t("webhooks.common.noDeliveryTest")
            : [lastDeliveryWords(w, nowS), lastEvent, lastNote].filter(Boolean).join(" · ")}
        </span>
      </p>
      {unsigned24h > 0 && (
        <p className={`${styles.hint} ${styles.wordDegraded}`} data-testid="webhook-unsigned">
          {t("webhooks.common.unsignedRefused", { unsigned: unsignedWords(unsigned24h) })}
        </p>
      )}
      <p className={styles.hint}>
        {t("webhooks.panel.hint")}
      </p>
    </section>
  );
}
