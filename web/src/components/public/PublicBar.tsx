import { ChevronDown, ChevronLeft, ChevronUp } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import { BrandMark } from "../brand/Brand";
import { hostOf, useBrand } from "../../app/brand";
import styles from "./PublicBar.module.css";
import { useViewerT } from "../../lib/i18n/useViewerT";

/** The one header of every public page (#2068): a shared session (`/p/`), a shared reply (`/r/`)
 *  and a publicly shared artifact (`/artifacts/p/<id>/`).
 *
 *  - The mark is a link to the product's site (battlelabos.com as built, #2551) in a NEW tab, so a
 *    visitor never loses the share they are reading; `noopener noreferrer` gives that tab no handle on this one and no Referer (the
 *    page's address can carry a share token).
 *  - The bar collapses to a small tab (the mark and an expand control) floating over the page's
 *    top-right corner, so the content below gets the whole viewport. The choice lasts for the
 *    visit (`sessionStorage`); storage a browser refuses just means it isn't remembered.
 *  - `children` are the page's own facts (title, chips), shown only while the bar is open.
 *  - `back` (the operator's own artifact view only) is a Back link to the app page the view was
 *    opened from, in this tab, kept in the collapsed tab too so a full-screen view still has it. */
export const COLLAPSE_KEY = "battlelab.publicBar.collapsed";

function readCollapsed(): boolean {
  try {
    return window.sessionStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) window.sessionStorage.setItem(COLLAPSE_KEY, "1");
    else window.sessionStorage.removeItem(COLLAPSE_KEY);
  } catch {
    // Storage refused (private mode, a blocked origin): the bar still toggles, just not remembered.
  }
}

export function PublicBar({
  children,
  back,
}: {
  children?: ReactNode;
  back?: string;
}) {
  const t = useViewerT();
  const product = useBrand();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = useCallback(() => {
    setCollapsed((c) => {
      writeCollapsed(!c);
      return !c;
    });
  }, []);

  // The product (#2551 W1): its mark and name, linked to its site when it has one.
  const site = product.links.site;
  const host = hostOf(site);
  const brand = site && host ? (
    <a
      className={styles.brand}
      href={site}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t("publicPage.bar.siteAria", { product: product.name, host })}
      data-testid="public-bar-brand"
    >
      <BrandMark size={20} />
      {!collapsed && <span className={styles.name}>{product.name}</span>}
    </a>
  ) : (
    <span className={styles.brand} aria-label={product.name} data-testid="public-bar-brand">
      <BrandMark size={20} />
      {!collapsed && <span className={styles.name}>{product.name}</span>}
    </span>
  );

  const backLink = back ? (
    <a
      className={styles.back}
      href={back}
      aria-label={t("publicPage.bar.backAria")}
      title={t("publicPage.bar.backAria")}
      data-testid="public-bar-back"
    >
      <ChevronLeft size={16} aria-hidden="true" />
      {!collapsed && <span>{t("publicPage.bar.back")}</span>}
    </a>
  ) : null;

  if (collapsed)
    return (
      <header className={styles.tab} data-testid="public-bar" data-collapsed="true">
        {backLink}
        {brand}
        <button
          type="button"
          className={styles.toggle}
          onClick={toggle}
          aria-expanded={false}
          aria-label={t("publicPage.bar.expand")}
          title={t("publicPage.bar.expand")}
          data-testid="public-bar-toggle"
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      </header>
    );

  return (
    <header className={styles.bar} data-testid="public-bar" data-collapsed="false">
      {backLink}
      {brand}
      {children}
      <button
        type="button"
        className={styles.toggle}
        onClick={toggle}
        aria-expanded={true}
        aria-label={t("publicPage.bar.collapse")}
        title={t("publicPage.bar.collapse")}
        data-testid="public-bar-toggle"
      >
        <ChevronUp size={16} aria-hidden="true" />
      </button>
    </header>
  );
}
