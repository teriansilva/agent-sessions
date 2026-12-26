import { useEffect, useRef, useState } from "react";
import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { LinkEntry } from "../../lib/linkEntry";
import styles from "./HandoffStub.module.css";

/** What a new tab shows after an existing BattleLab tab took its link (#1232).
 *
 *  A page cannot raise another tab, and may close itself only if a script opened it — so "Close
 *  this tab" is best effort, and says so when the browser refuses. "Open here instead" boots the
 *  app in this tab after all, on the same link. */
export function HandoffStub({
  entry,
  onOpenHere,
}: {
  entry: LinkEntry;
  onOpenHere: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const [refused, setRefused] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => closeRef.current?.focus(), []);
  const open = entry.kind === "session" ? t("links.handoff.sessionOpen") : t("links.handoff.missionOpen");
  return (
    <main className={styles.page} data-testid="link-handoff-stub">
      <section className={styles.card} aria-labelledby="handoff-title">
        <h1 id="handoff-title" className={styles.title}>
          {t("links.handoff.title", { product: brand.name })}
        </h1>
        <p className={styles.text}>
          {open} {t("links.handoff.body", { product: brand.name })}
        </p>
        <div className={styles.actions}>
          <button
            ref={closeRef}
            type="button"
            className={styles.close}
            onClick={() => {
              window.close();
              // Still here a moment later: the browser kept a tab it did not let a script open.
              setTimeout(() => setRefused(true), 150);
            }}
          >
            {t("links.handoff.close")}
          </button>
          <button type="button" className={styles.here} onClick={onOpenHere}>
            {t("links.handoff.openHere")}
          </button>
        </div>
        {refused && (
          <p className={styles.note} role="status">
            {t("links.handoff.refused")}
          </p>
        )}
      </section>
    </main>
  );
}
