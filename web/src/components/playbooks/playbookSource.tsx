/** Where a playbook copy came from (#2144), for its card's source tag and provenance line and its
 *  detail's Source fact. */
import type { ReactNode } from "react";
import { Box, GalleryHorizontal } from "lucide-react";
import { SharedMark } from "../librarySharing/SharedMark";
import type { PlaybookCardData } from "../../types/playbooks";
import type { LibrarySource } from "../library/LibraryCard";
import { ImportedMark } from "../share/ShareDialogs";
import { t } from "../../lib/i18n/runtime";

/** What a playbook copy IS (#2144): bundled and catalog by its store; a local one by where it came
 *  from — the public gallery (its recorded origin), a file (the share-import ledger) or this host. */
export function playbookSource(
  card: PlaybookCardData,
  fromFile: boolean,
  /** A paired instance keeps this copy in sync here (#2128). */
  mirrored = false,
): LibrarySource {
  if (card.source !== "local") return card.source;
  if (mirrored) return "shared";
  if (card.gallery_origin) return "gallery";
  return fromFile ? "imported" : "local";
}

/** The provenance line a card's footer and a detail's Source fact share. */
export function playbookProvenance(
  card: PlaybookCardData,
  source: LibrarySource,
  sharedBy?: string,
): ReactNode {
  switch (source) {
    case "shared":
      return <SharedMark peer={sharedBy} />;
    case "gallery":
      return (
        <>
          <GalleryHorizontal size={14} aria-hidden />
          {t("playbooks.source.gallery")}
          {card.gallery_origin?.publisher && (
            <>
              {" · "}
              <b>{card.gallery_origin.publisher}</b>
            </>
          )}
        </>
      );
    case "imported":
      return <ImportedMark />;
    case "bundled":
      return (
        <>
          <Box size={14} aria-hidden />
          {t("playbooks.source.bundled")}
        </>
      );
    case "catalog":
      return t("playbooks.source.catalog");
    default:
      return t("playbooks.source.local");
  }
}
