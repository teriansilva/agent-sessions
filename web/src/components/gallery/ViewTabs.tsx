/** "Yours | Shared with me | Public gallery" — the views one Library entry holds (#2128 added the
 *  middle one) (#1440; named so by #2144, which
 *  gives both one toolbar and one card). Plain links, so each view keeps its own URL and the back
 *  button works. Playbooks also hold "Mission plans" (#2626): that page lost its own menu entry
 *  and is a tab here, with its own title and lede. */
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { X } from "lucide-react";
import { galleryPath, MISSION_PLANS_PATH, outsideSkillsPath, PLAYBOOKS_PATH, SKILLS_PATH, SPECIALISTS_PATH } from "../../lib/routes";
import { sharedViewPath } from "../../lib/librarySharing";
import { useT } from "../../lib/i18n/useT";
import type { GalleryKind } from "../../types/gallery";
import styles from "./viewTabs.module.css";

export function ViewTabs({
  kind,
  view,
}: {
  /** A specialist has no public gallery: its views are Yours and Shared with me (#2128 P4). */
  kind: GalleryKind | "specialist";
  /** `plans` is Playbooks' Mission plans page (#2626); `outside` is Skills' outside libraries
   *  (#2849). */
  view: "local" | "shared" | "plans" | "gallery" | "outside";
}) {
  const t = useT();
  const local = kind === "playbook" ? PLAYBOOKS_PATH : kind === "specialist" ? SPECIALISTS_PATH : SKILLS_PATH;
  const label =
    kind === "playbook"
      ? t("gallery.viewTabs.playbook")
      : kind === "specialist"
        ? t("gallery.viewTabs.specialist")
        : t("gallery.viewTabs.skill");
  // A phone shortens the two long labels so three tabs fit one row; the link's name stays whole.
  const tab = (to: string, here: boolean, label: string, short?: string) => (
    <Link
      className={styles.tab}
      to={to}
      aria-current={here ? "page" : undefined}
      aria-label={short ? label : undefined}
    >
      {short ? (
        <>
          <span className={styles.long}>{label}</span>
          <span className={styles.short}>{short}</span>
        </>
      ) : (
        label
      )}
    </Link>
  );
  return (
    <nav className={styles.tabs} aria-label={label}>
      {tab(local, view === "local", t("gallery.viewTabs.yours"))}
      {/* What paired instances share with this one (#2128): live copies kept in sync. */}
      {tab(sharedViewPath(kind), view === "shared", t("gallery.viewTabs.shared"), t("gallery.viewTabs.sharedShort"))}
      {kind === "playbook" &&
        tab(MISSION_PLANS_PATH, view === "plans", t("gallery.viewTabs.plans"), t("gallery.viewTabs.plansShort"))}
      {kind !== "specialist" &&
        tab(galleryPath(kind), view === "gallery", t("gallery.viewTabs.gallery"), t("gallery.viewTabs.galleryShort"))}
      {kind === "skill" &&
        tab(outsideSkillsPath(), view === "outside", t("gallery.viewTabs.outside"), t("gallery.viewTabs.outsideShort"))}
    </nav>
  );
}

/** Location state an old gallery link carries to where it landed (`LegacyGalleryRedirect`). */
export interface GalleryLandingState {
  galleryNote?: string;
}

/** The one-line, dismissible note an old gallery link lands with. The text is composed by the
 *  redirect from fixed strings (and an ID it already validated); React renders it as text. */
export function LandingNote() {
  const state = useLocation().state as GalleryLandingState | null;
  const note = typeof state?.galleryNote === "string" ? state.galleryNote : "";
  const [closed, setClosed] = useState<string | null>(null);
  const t = useT();
  if (!note || closed === note) return null;
  return (
    <p className={styles.note} role="status" data-testid="gallery-landing-note">
      <span>{note}</span>
      <button type="button" aria-label={t("gallery.landing.dismiss")} onClick={() => setClosed(note)}>
        <X size={16} aria-hidden />
      </button>
    </p>
  );
}
