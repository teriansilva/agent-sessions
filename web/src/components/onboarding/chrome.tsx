/** The setup overlay's frame (#463), shared by first-run setup, the tour, "More to set up" and the
 *  white-label "Make it yours" wizard (#2636): the branded bar with its close button, Esc to close,
 *  focus moved inside, and the step pane with its foot row. */
import { X } from "lucide-react";
import { useEffect, useRef } from "react";

import { isCustom, STOCK_WORDMARK, useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import styles from "../../routes/Onboarding.module.css";
import { BrandMark } from "../brand/Brand";

export function Overlay({
  children,
  onClose,
  title,
  tag,
  wide,
}: {
  children: React.ReactNode;
  onClose: () => void;
  title: string;
  /** The bar's tag when it says more than the title (a step count); the title otherwise. */
  tag?: string;
  wide?: boolean;
}) {
  const t = useT();
  const product = useBrand();
  // Esc closes (skips) the overlay.
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [onClose]);
  // Focus moves INTO the overlay (#987). A frame late on purpose: opened from the Help menu in the
  // phone drawer, the menu and the drawer close in the same commit and each restores its trigger a
  // frame later — a synchronous focus here would be undone by those restores. This frame is queued
  // after theirs, so it runs after them; and it leaves focus alone if it already arrived inside.
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const card = cardRef.current;
      if (card && !card.contains(document.activeElement)) card.focus();
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <div
      className={styles.scrim}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        className={`${styles.card} ${wide ? styles.wide : ""}`}
      >
        <header className={styles.bar}>
          <span className={styles.brand}>
            <BrandMark size={18} />
            {/* One flex item: the bar's gap belongs between the mark and the word, not inside it. */}
            {isCustom(product) ? (
              <span data-testid="onboarding-brand">{product.name.toUpperCase()}</span>
            ) : (
              <span>
                {STOCK_WORDMARK[0]}
                <b>{STOCK_WORDMARK[1]}</b>
              </span>
            )}
          </span>
          <span className={styles.barTag}>{(tag ?? title).toUpperCase()}</span>
          <button
            type="button"
            className={styles.x}
            aria-label={t("onboarding.common.close")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </header>
        <div className={styles.cardBody}>{children}</div>
      </div>
    </div>
  );
}

export function Step({
  title,
  desc,
  aside,
  children,
}: {
  title: string;
  desc: string;
  /** Beside the title and description (the first step's language picker); above them on a phone. */
  aside?: React.ReactNode;
  children: React.ReactNode;
}) {
  const head = (
    <>
      <h2 className={styles.h2}>{title}</h2>
      <p className={styles.desc}>{desc}</p>
    </>
  );
  return (
    <div className={styles.stepPane}>
      {aside ? (
        <div className={styles.stepHead}>
          <div className={styles.stepHeadText}>{head}</div>
          <div className={styles.stepAside}>{aside}</div>
        </div>
      ) : (
        head
      )}
      <div className={styles.stepBody}>{children}</div>
    </div>
  );
}

export function Foot({ children }: { children: React.ReactNode }) {
  return <div className={styles.footRow}>{children}</div>;
}
