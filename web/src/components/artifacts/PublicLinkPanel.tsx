/** A public artifact's link and its controls: the link with Copy, what it carries (password, expiry,
 *  no header), since when, and Revoke. One panel for the artifact's page and the artifact view's
 *  Share dialog, so both say and offer the same. A relay copy whose upload didn't confirm (#2190)
 *  shows only its revoke. The caller owns the clipboard and the revoke confirm. */
import { Ban, Copy } from "lucide-react";

import { serviceOf, useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { Artifact, ArtifactDetail } from "../../types/artifacts";
import { LinkFacts } from "./ArtifactBits";
import { absoluteLink } from "./artifactModel";
import styles from "./artifacts.module.css";

const when = (epoch: number) =>
  new Date(epoch * 1000).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function PublicLinkPanel({
  artifact: a,
  onCopy,
  onRevoke,
}: {
  artifact: Artifact | ArtifactDetail;
  onCopy: (link: string) => void;
  /** Ask to end the link; the element is where focus returns after the confirm. */
  onRevoke: (returnTo: HTMLElement) => void;
}) {
  const t = useT();
  const brand = useBrand();
  if (a.relay_uncertain)
    return (
      <div data-testid="artifact-relay-uncertain">
        <p className={styles.note}>{t("artifacts.sharing.uncertain", { relay: serviceOf(brand, "relay") })}</p>
        <button
          type="button"
          className={styles.dangerBtn}
          onClick={(e) => onRevoke(e.currentTarget)}
          data-testid="artifact-revoke"
        >
          <Ban size={14} aria-hidden="true" />
          {t("artifacts.sharing.revokeCopy")}
        </button>
      </div>
    );
  if (!a.public_url) return null;
  const link = absoluteLink(a.public_url, window.location.origin);
  return (
    <>
      <div className={styles.linkRow}>
        <span
          className={styles.linkField}
          data-testid="artifact-public-url"
        >
          {link}
        </span>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => onCopy(link)}
        >
          <Copy size={14} aria-hidden="true" />
          {t("artifacts.sharing.copy")}
        </button>
      </div>
      <LinkFacts artifact={a} />
      <p className={styles.note}>
        {a.public_since
          ? `${t("artifacts.sharing.since", { when: when(a.public_since) })} `
          : ""}
        {a.public_has_password
          ? t("artifacts.sharing.anyoneWithPassword")
          : t("artifacts.sharing.anyone")}{" "}
        {t("artifacts.sharing.latest")}
        {a.public_has_password ||
        a.public_expires_at ||
        a.public_header === false
          ? ` ${t("artifacts.sharing.toChange")}`
          : ""}
      </p>
      <div>
        <button
          type="button"
          className={styles.dangerBtn}
          onClick={(e) => onRevoke(e.currentTarget)}
          data-testid="artifact-revoke"
        >
          <Ban size={14} aria-hidden="true" />
          {t("artifacts.menu.revoke")}
        </button>
      </div>
      <p className={styles.note}>{t("artifacts.confirm.revokeBody")}</p>
    </>
  );
}
