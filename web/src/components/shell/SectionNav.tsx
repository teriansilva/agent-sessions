/** The section nav: the top bar's row above 800px, ONE switcher on a phone (#1058, #2756).
 *
 *  The list itself is `sections.ts`, rendered in one of two forms, never both: `useIsMobile` (the
 *  shell's one ≤800px line) picks which, so a destination is never in the DOM twice.
 *
 *  **Above 800px: the row.** Each section is a labelled link. **A section with children is a SPLIT
 *  control (#1069).** The label stays a plain link to the section's own destination, and a chevron
 *  beside it opens the shared `AnchoredMenu` with every child. The menu is portalled: the desktop
 *  `.hud-topbar` is a `backdrop-filter` stacking context that the pane paints over (#752, #987).
 *
 *  **At ≤800px: one switcher (#2756).** Five section tiles and four chevrons at 21–38px made the
 *  phone bar unreadable. The phone shows ONE plate naming the current section (its icon and label;
 *  the label ellipsizes, and below 360px it is clipped visually). It opens `AnchoredMenu`'s bottom
 *  sheet ("Go to"): every section except Dashboard as a row linking to its own destination, its
 *  other children in a grid under it. Dashboard is the logo's link (App.tsx), so the sheet does not
 *  repeat it. The child that IS the section's own destination is not listed again: the row is that
 *  link. Every line is a `role="menuitem"` link; the grid wrapper is `role="none"`.
 *
 *  On a child's route the parent carries `aria-current="true"` rather than `"page"`: its link goes
 *  somewhere else (the last session), so claiming it IS the page would be false. The child's own
 *  menu entry is the one that says `"page"`. The same rule holds in both forms.
 *
 *  **NIGHTJAR v5 (#1589).** Each desktop entry is a plate (`nj-plate`: the chamfer is painted
 *  behind it, so the corners stay part of the hit area — #946), numbered by its place in
 *  `SECTIONS` (01, 02, …, `aria-hidden`). A section with a sub-menu is ONE plate holding both
 *  controls. The phone switcher is one `nj-plate` too.
 */
import { ChevronDown, LayoutGrid } from "lucide-react";
import { Fragment } from "react";
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { useIsMobile } from "../../lib/useIsMobile";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { useNotifications } from "../pulse/notificationsStore";
import {
  SECTIONS,
  type Section,
  type SectionId,
  type SubsectionId,
} from "./sections";
import styles from "./SectionNav.module.css";

export function SectionNav({
  active,
  activeSub = null,
  sessionsPath,
  onNavigate,
}: {
  /** Which section the current route belongs to, or `null` on a route that is none of them
   *  (Settings). Decided by the shell — see `activeSection`. */
  active: SectionId | null;
  /** Which sub-menu entry the route is, when it is one — see `activeSubsection`. */
  activeSub?: SubsectionId | null;
  /** Where Sessions points: the last session route seen, so leaving and coming back lands on the
   *  session you were in rather than the new-session landing. */
  sessionsPath: string;
  /** Closes the mobile drawer. A same-route tap does not change `location.pathname`, so the
   *  shell's route effect never fires and the drawer would stay open over the page (#283). */
  onNavigate: () => void;
}) {
  // Subscribes the bar to the language: the labels are `sections.ts`'s, read through the runtime.
  const t = useT();
  /** `"page"` when the route IS this link's target; `"true"` when it is one of the section's
   *  children that this link does not point at. */
  const parentCurrent = (s: Section) => {
    if (active !== s.id) return undefined;
    if (!s.children) return "page" as const;
    const own = ownChild(s)!;
    return activeSub === own.id ? ("page" as const) : ("true" as const);
  };

  const phone = useIsMobile();
  if (phone)
    return (
      <PhoneSwitcher
        active={active}
        activeSub={activeSub}
        sessionsPath={sessionsPath}
        onNavigate={onNavigate}
        parentCurrent={parentCurrent}
      />
    );

  const link = (s: Section, plate: boolean) => (
    <Link
      key={s.id}
      className={plate ? "nj-plate" : undefined}
      to={s.to ?? sessionsPath}
      aria-current={parentCurrent(s)}
      onClick={onNavigate}
      // For the eye at icon-only widths; the link's own text is its accessible name.
      title={s.beta ? t("shell.nav.betaTitle", { label: s.label }) : s.label}
      data-section={s.id}
    >
      <s.Icon size={16} aria-hidden="true" />
      <span className="section-nav-ix" aria-hidden="true">
        {String(SECTIONS.indexOf(s) + 1).padStart(2, "0")}
      </span>
      <span className="section-nav-label">{s.label}</span>
      {/* BETA (#1085): for the eye only. The link's name stays "Missions" — the tag is not part
          of the destination, and every spec and screen reader that names it keeps working. The
          `title` says it in words. */}
      {s.beta ? (
        <span className="section-nav-beta" aria-hidden="true">
          {/* The word on a labelled tile; on the ≤800px icon-only tile (28px wide at 320px) a
              10px "BETA" cannot fit, so it is the letter (#1531: 10px is the type floor). */}
          <span className="section-nav-beta-long">{t("shell.nav.beta")}</span>
          <span className="section-nav-beta-short">β</span>
        </span>
      ) : null}
    </Link>
  );

  return (
    <nav
      className="section-nav"
      aria-label={t("shell.nav.label")}
      data-testid="section-nav"
    >
      {SECTIONS.map((s) => {
        if (!s.children) return link(s, true);
        return (
          <span
            key={s.id}
            className={`section-nav-split nj-plate${active === s.id ? " is-active" : ""}`}
          >
            {link(s, false)}
            <AnchoredMenu
              label={t("shell.nav.menu", { label: s.label })}
              trigger={<ChevronDown size={14} aria-hidden="true" />}
              triggerClassName="section-nav-chevron"
              triggerTestId={`section-menu-${s.id}`}
              menuTestId={`section-menu-${s.id}-panel`}
              focus="first-item"
              portal
              classes={{
                wrap: styles.wrap,
                panel: styles.panel,
                items: styles.items,
              }}
            >
              {(close) =>
                s.children!.map((c) => (
                  <Link
                    key={c.id}
                    role="menuitem"
                    className={styles.item}
                    to={c.to ?? sessionsPath}
                    aria-current={
                      active === s.id && activeSub === c.id ? "page" : undefined
                    }
                    onClick={() => {
                      close();
                      onNavigate();
                    }}
                    data-subsection={c.id}
                  >
                    <span className={styles.icon} aria-hidden="true">
                      <c.Icon size={15} />
                    </span>
                    {c.label}
                    {c.count ? <SubCount /> : null}
                  </Link>
                ))
              }
            </AnchoredMenu>
          </span>
        );
      })}
    </nav>
  );
}

/** The child a section's own link points at: the one with the section's own target (#2604: no
 *  longer necessarily the first entry of the menu). */
function ownChild(s: Section) {
  if (!s.children) return null;
  return s.children.find((c) => c.to === s.to) ?? s.children[0];
}

/** The phone form (#2756): one plate naming the current section, opening the "Go to" sheet. */
function PhoneSwitcher({
  active,
  activeSub,
  sessionsPath,
  onNavigate,
  parentCurrent,
}: {
  active: SectionId | null;
  activeSub: SubsectionId | null;
  sessionsPath: string;
  onNavigate: () => void;
  parentCurrent: (s: Section) => "page" | "true" | undefined;
}) {
  const t = useT();
  const current = SECTIONS.find((s) => s.id === active) ?? null;
  const Icon = current?.Icon ?? LayoutGrid;
  const name = current?.label ?? t("shell.nav.sections");
  return (
    <nav
      className="section-nav section-nav-phone"
      aria-label={t("shell.nav.label")}
      data-testid="section-nav"
    >
      <AnchoredMenu
        label={t("shell.nav.goTo")}
        // The visible label is in the name (WCAG 2.5.3): "Sections, current: Sessions".
        triggerLabel={current ? t("shell.nav.sectionsCurrent", { label: current.label }) : t("shell.nav.sections")}
        triggerTitle={current ? t("shell.nav.goToFrom", { label: current.label }) : t("shell.nav.goToEllipsis")}
        trigger={
          <>
            <Icon size={17} aria-hidden="true" className="section-switch-icon" />
            <span className="section-switch-label" aria-hidden="true">
              {name}
            </span>
            <ChevronDown size={15} aria-hidden="true" className="section-switch-chev" />
          </>
        }
        triggerClassName="section-switch nj-plate"
        triggerTestId="section-switcher"
        menuTestId="section-switcher-panel"
        // The sheet focuses itself, not its first row: a focused row is painted like the current
        // one, and on open that read as "you are in HQ" (#2756). Arrow keys still reach every row.
        focus="menu"
        portal
        classes={{ wrap: styles.switchWrap, panel: styles.sheetPanel, items: styles.sheetItems }}
      >
        {(close) =>
          // Dashboard is the logo's link; the sheet lists the other four.
          SECTIONS.filter((s) => s.id !== "ask").map((s) => {
            const own = ownChild(s);
            const kids = s.children?.filter((c) => c !== own) ?? [];
            return (
              <Fragment key={s.id}>
                <Link
                  role="menuitem"
                  className={`${styles.item} ${styles.secRow}`}
                  to={s.to ?? sessionsPath}
                  aria-current={parentCurrent(s)}
                  data-in={active === s.id ? "" : undefined}
                  onClick={() => {
                    close();
                    onNavigate();
                  }}
                  data-section={s.id}
                >
                  <span className={styles.icon} aria-hidden="true">
                    <s.Icon size={18} />
                  </span>
                  {s.label}
                  {s.beta ? <span className={styles.beta}> ({t("shell.nav.beta")})</span> : null}
                </Link>
                {kids.length > 0 && (
                  <div role="none" className={styles.kids}>
                    {kids.map((c) => (
                      <Link
                        key={c.id}
                        role="menuitem"
                        className={`${styles.item} ${styles.kid}`}
                        to={c.to ?? sessionsPath}
                        aria-current={
                          active === s.id && activeSub === c.id ? "page" : undefined
                        }
                        onClick={() => {
                          close();
                          onNavigate();
                        }}
                        data-subsection={c.id}
                      >
                        <span className={styles.icon} aria-hidden="true">
                          <c.Icon size={15} />
                        </span>
                        <span className={styles.kidLabel}>{c.label}</span>
                        {c.count ? <SubCount /> : null}
                      </Link>
                    ))}
                  </div>
                )}
              </Fragment>
            );
          })
        }
      </AnchoredMenu>
    </nav>
  );
}

/** The bell's unread count on its HQ entry (#2146): the badge's look, plus words for assistive
 *  tech. Read from the store the bell already polls, so it is the same number, never a second one.
 *  Mounted only while the menu is open. */
function SubCount() {
  const t = useT();
  const { unread } = useNotifications();
  if (unread <= 0) return null;
  return (
    <span className={styles.count} data-testid="section-sub-count">
      <span aria-hidden="true">{unread > 99 ? "99+" : unread}</span>
      <span className="nj-sr-only">{t("shell.nav.unread", { count: unread })}</span>
    </span>
  );
}
