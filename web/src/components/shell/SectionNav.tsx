/** The section nav: the top bar's row (#1058).
 *
 *  The list itself is `sections.ts`. The phone drawer used to repeat it as a labelled column; that
 *  copy is gone (#1069 follow-up) — it duplicated the bar directly above it and took a third of the
 *  drawer. At icon-only widths each entry is still named by its own text and its `title`.
 *
 *  **The label is always in the DOM.** At ≤640px the bar goes icon-only, and it does that by
 *  clipping the label visually (`App.css`), never by `display: none` — a link whose text is removed
 *  has no accessible name, and a row of unnamed icons is exactly the surface a screen-reader
 *  operator cannot use. Same text, same element, different paint. That is also why there is no
 *  `aria-label` here: a second copy of the name is a second copy to drift.
 *
 *  **A section with children is a SPLIT control in the bar (#1069).** The label stays a plain link
 *  to the section's own destination, and a chevron beside it opens the shared `AnchoredMenu` with
 *  every child. The menu is portalled: the desktop `.hud-topbar` is a `backdrop-filter` stacking
 *  context that the pane paints over (#752, #987). The same control serves a phone.
 *
 *  On a child's route the parent carries `aria-current="true"` rather than `"page"`: its link goes
 *  somewhere else (the last session), so claiming it IS the page would be false. The child's own
 *  menu entry is the one that says `"page"`.
 *
 *  **NIGHTJAR v5 (#1589).** Each entry is a plate (`nj-plate`: the chamfer is painted behind it, so
 *  the corners stay part of the hit area — #946), numbered by its place in `SECTIONS` (01, 02, …,
 *  `aria-hidden`: the number is not part of the destination's name). A section with a sub-menu is
 *  ONE plate holding both controls: the link and the chevron keep their own hit areas and
 *  behaviour, the plate is the group's.
 *
 *  **A group label is text, not an entry (#2626).** "Building blocks" in the Workflows menu is a
 *  `role="presentation"` line between menu items: it is not a link, takes no focus, and the arrow
 *  keys pass it because `AnchoredMenu` walks `[role="menuitem"]` only. It names the items after
 *  it through the `role="group"` that wraps them.
 */
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Link } from "react-router-dom";

import { AnchoredMenu } from "../ui/AnchoredMenu";
import { useNotifications } from "../pulse/notificationsStore";
import {
  SECTIONS,
  type Section,
  type SectionId,
  type Subsection,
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
  /** `"page"` when the route IS this link's target; `"true"` when it is one of the section's
   *  children that this link does not point at. */
  const parentCurrent = (s: Section) => {
    if (active !== s.id) return undefined;
    if (!s.children) return "page" as const;
    // The child this link points at: the one with the section's own target (#2604: no longer
    // necessarily the first entry of the menu).
    const own = s.children.find((c) => c.to === s.to) ?? s.children[0];
    return activeSub === own.id ? ("page" as const) : ("true" as const);
  };

  const link = (s: Section, plate: boolean) => (
    <Link
      key={s.id}
      className={plate ? "nj-plate" : undefined}
      to={s.to ?? sessionsPath}
      aria-current={parentCurrent(s)}
      onClick={onNavigate}
      // For the eye at icon-only widths; the link's own text is its accessible name.
      title={s.beta ? `${s.label} (beta)` : s.label}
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
          <span className="section-nav-beta-long">Beta</span>
          <span className="section-nav-beta-short">β</span>
        </span>
      ) : null}
    </Link>
  );

  return (
    <nav
      className="section-nav"
      aria-label="Main sections"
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
              label={`${s.label} menu`}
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
              {(close) => {
                const item = (c: Subsection) => (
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
                );
                // Entries before the first group label are plain items; each label opens a group
                // that runs to the next label (or the end).
                const out: ReactNode[] = [];
                let group: { label: string; items: Subsection[] } | null = null;
                const flush = () => {
                  if (!group) return;
                  const g = group;
                  out.push(
                    <div
                      key={`group-${g.label}`}
                      role="group"
                      aria-label={g.label}
                      className={styles.group}
                    >
                      <div
                        role="presentation"
                        className={styles.groupLabel}
                        data-testid="section-menu-group"
                      >
                        {g.label}
                      </div>
                      {g.items.map(item)}
                    </div>,
                  );
                  group = null;
                };
                for (const c of s.children!) {
                  if (c.group) {
                    flush();
                    group = { label: c.group, items: [c] };
                  } else if (group) group.items.push(c);
                  else out.push(item(c));
                }
                flush();
                return out;
              }}
            </AnchoredMenu>
          </span>
        );
      })}
    </nav>
  );
}

/** The bell's unread count on its HQ entry (#2146): the badge's look, plus words for assistive
 *  tech. Read from the store the bell already polls, so it is the same number, never a second one.
 *  Mounted only while the menu is open. */
function SubCount() {
  const { unread } = useNotifications();
  if (unread <= 0) return null;
  return (
    <span className={styles.count} data-testid="section-sub-count">
      <span aria-hidden="true">{unread > 99 ? "99+" : unread}</span>
      <span className="nj-sr-only">, {unread} unread</span>
    </span>
  );
}
