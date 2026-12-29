/** Shared artifact repositories (#2347 P1): the pure wording the Repositories tab, a repository's
 *  page and its dialogs share. Nothing here reads the DOM or the network. */
import { STOCK_BRAND } from "../../app/brand";
import { formatNumber, siteLocale } from "../../lib/i18n/format";
import { t } from "../../lib/i18n/runtime";
import type { ArtifactRepo, RepoAddedBy } from "../../types/artifacts";
import { formatSize } from "./artifactModel";

/** The server's rule (`repo_store.NAME_RE`), so the dialog can say it before the request. The
 *  server decides; this only words the hint. */
export const REPO_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
export const repoNameHint = () => t("artifactRepos.model.nameHint");

export const itemsLabel = (n: number) =>
  t("artifactRepos.model.items", { count: n, n: formatNumber(n, undefined, siteLocale("US")) });

/** `412 MB of 2 GB`: the repository's distinct bytes against its quota. */
export const storageLabel = (bytes: number, quota: number) =>
  t("artifactRepos.model.storage", { used: formatSize(bytes), quota: formatSize(quota) });

/** A repository row's facts: `38 items · 412 MB of 2 GB`. */
export const repoFacts = (r: ArtifactRepo) =>
  `${itemsLabel(r.items)} · ${storageLabel(r.bytes, r.quota_bytes)}`;

/** Who added an item, as the page words it: this BattleLab (you, or a session by its title when
 *  known, else its key), or a paired instance that contributes (#2347 P3) by the name this
 *  operator gave it, else "a paired instance". */
export function addedByLabel(
  by: RepoAddedBy,
  sessionTitle?: string | null,
  peerName?: string | null,
  product: string = STOCK_BRAND.name,
): { who: string; how: string } {
  const here = t("artifactRepos.model.addedBy.here", { product });
  if (by.kind === "operator") return { who: here, how: t("artifactRepos.model.addedBy.you") };
  if (by.kind === "peer")
    return {
      who: peerName || t("artifactRepos.common.aPairedInstance"),
      how: t("artifactRepos.model.addedBy.peer"),
    };
  return { who: here, how: sessionTitle || by.session_key };
}
