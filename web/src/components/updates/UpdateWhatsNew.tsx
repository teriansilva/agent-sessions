/** Settings → Updates: what this build brought, and where the full notes are (#1085).
 *
 *  The summary is the newest release BUNDLED in this build (`whatsnew/releases.ts`, empty since
 *  #2013 until generated release notes replace it) — the build
 *  only knows its own notes, and fetching another version's from the server would be a new
 *  outbound call. So it describes what you have, and the button opens the full What's new dialog.
 *
 *  **The GitHub link is stable-only.** A stable install runs a tagged release, which has a release
 *  page: the available one when an update is offered, otherwise the installed one. The main
 *  channel runs a commit of the development branch, which has no release and no notes, so it
 *  says that instead of linking to a page that does not describe it.
 *
 *  **A renamed deck (#2551 W1)** shows none of BattleLab's notes (`shownReleases`) and no link to
 *  BattleLab's GitHub: the brand's links have no release notes, and absent means hidden. It says
 *  which BattleLab release it is based on instead ("Based on BattleLab 0.24"), the attribution
 *  rule's line for this card.
 */
import { ExternalLink, Sparkles } from "lucide-react";

import { STOCK_BRAND, useBrand } from "../../app/brand";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { releaseNotesUrl } from "../../lib/links";
import { newestRelease, releaseLabel } from "../../whatsnew/due";
import {
  basedOnVersion,
  bundledReleases,
  shownReleases,
  type WhatsNewRelease,
} from "../../whatsnew/releases";

import styles from "./UpdateWhatsNew.module.css";

export function UpdateWhatsNew({
  channel,
  current,
  available,
  onOpen,
  releases = bundledReleases(),
}: {
  channel: string;
  /** The running version (`/api/version`). */
  current: string | null;
  /** The channel's latest ref when an update is offered, else null. */
  available: string | null;
  /** Opens the What's new dialog; absent outside the shell. */
  onOpen?: () => void;
  releases?: readonly WhatsNewRelease[];
}) {
  const t = useT();
  const brand = useBrand();
  const renamed = brand.attribution.based_on;
  const newest = newestRelease(shownReleases(renamed, releases));
  const intro = newest?.slides[0];
  const stable = channel !== "main";
  const notes = stable && !renamed ? releaseNotesUrl(available) ?? releaseNotesUrl(current) : null;
  const notesFor = stable ? (releaseNotesUrl(available) ? available : current) : null;
  const upstream = brand.attribution.upstream || STOCK_BRAND.name;
  const basedOn = basedOnVersion(current);

  return (
    <section className={styles.box} aria-labelledby="update-whats-new-h" data-testid="update-whats-new">
      <h3 id="update-whats-new-h" className={styles.h}>
        {newest
          ? t("updates.whatsNew.titleFor", { version: releaseLabel(newest.version) })
          : t("updates.whatsNew.title")}
      </h3>
      {intro ? (
        <>
          <p className={styles.title}>{intro.title}</p>
          {intro.tiles?.length ? (
            <ul className={styles.list}>
              {intro.tiles.map((tile) => (
                <li key={tile.slide}>
                  <b>{tile.label}</b> — {tile.text}
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.body}>{intro.body}</p>
          )}
        </>
      ) : renamed ? (
        <p className={styles.body} data-testid="update-based-on">
          {basedOn
            ? t("updates.whatsNew.basedOn", { upstream, version: basedOn })
            : t("updates.whatsNew.basedOnNoVersion", { upstream })}
        </p>
      ) : (
        <p className={styles.body}>{t("updates.whatsNew.none")}</p>
      )}
      <div className={styles.actions}>
        {newest && onOpen ? (
          <button type="button" className={styles.open} onClick={onOpen}>
            <Sparkles size={14} aria-hidden="true" /> {t("updates.whatsNew.show")}
          </button>
        ) : null}
        {notes ? (
          <a
            className={styles.link}
            href={notes}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="update-release-notes"
          >
            {t("updates.whatsNew.notes", { version: notesFor?.replace(/^v?/, "v") ?? "" })}
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        ) : null}
      </div>
      {!stable && !renamed ? (
        <p className={styles.body} data-testid="update-main-notes">
          {rich(t("updates.whatsNew.main"), [(s) => <b>{s}</b>])}
        </p>
      ) : null}
    </section>
  );
}
