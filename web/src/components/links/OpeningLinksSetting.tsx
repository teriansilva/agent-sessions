import { useState } from "react";
import { useBrand } from "../../app/brand";
import { t } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import {
  readLinkOpenMode,
  writeLinkOpenMode,
  type LinkOpenMode,
} from "../../lib/linkOpenMode";
import { useIsMobile } from "../../lib/useIsMobile";
import styles from "../../routes/Settings.module.css";

const OPTIONS: { id: LinkOpenMode; label: string; description: string }[] = [
  {
    id: "ask",
    get label() { return t("links.opening.ask"); },
    get description() { return t("links.opening.askDesc"); },
  },
  {
    id: "fullscreen",
    get label() { return t("links.opening.fullscreen"); },
    get description() { return t("links.opening.fullscreenDesc"); },
  },
  {
    id: "map",
    get label() { return t("links.opening.map"); },
    get description() { return t("links.opening.mapDesc"); },
  },
];

/** Settings → Appearance → Opening links (#1232): how a session link from outside the app opens
 *  on THIS device. "Ask each time" is the reset. Not shown on a phone, where a link always opens
 *  full screen and there is nothing to choose. */
export function OpeningLinksSetting() {
  const t = useT();
  const brand = useBrand();
  const isMobile = useIsMobile();
  const [mode, setMode] = useState<LinkOpenMode>(readLinkOpenMode);
  if (isMobile) return null;
  return (
    <>
      <h3 className={styles.subhead} id="opening-links">
        {t("links.opening.title")}
      </h3>
      <p className={styles.hint}>{t("links.opening.hint", { product: brand.name })}</p>
      <div
        className={styles.themes}
        role="radiogroup"
        aria-labelledby="opening-links"
        data-testid="opening-links"
      >
        {OPTIONS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={mode === o.id}
            className={
              mode === o.id ? `${styles.themeCard} ${styles.active}` : styles.themeCard
            }
            onClick={() => {
              writeLinkOpenMode(o.id);
              setMode(o.id);
            }}
          >
            <span className={styles.themeName}>{o.label}</span>
            <span className={styles.themeDesc}>{o.description}</span>
          </button>
        ))}
      </div>
    </>
  );
}
