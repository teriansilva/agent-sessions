/** Shared repositories between paired instances (#2347 P2): the pure wording the Repositories tab,
 *  a host repository's access section, the Give access dialog, a peer's repository page and
 *  Settings → Peers share. Nothing here reads the DOM or the network. */
import { STOCK_BRAND } from "../../app/brand";
import { formatDate, formatTime, siteLocale } from "../../lib/i18n/format";
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type { Artifact, ArtifactProvenance } from "../../types/artifacts";
import type {
  RemoteAddedBy,
  RemoteCopy,
  RemoteRepo,
  RemoteRepoItem,
  RepoAccessLevel,
  RepoGrant,
  RepoOffer,
  RepoOfferState,
} from "../../types/remoteRepos";
import { ago, formatSize, revLabel } from "./artifactModel";
import { itemsLabel } from "./repoModel";

const DAY = 86400;
const MONTH_DAY = { month: "short", day: "numeric" } as const;
const MONTH_DAY_YEAR = { month: "short", day: "numeric", year: "numeric" } as const;
const clock = (d: Date) => formatTime(d, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB"));

/** `Feb 22`, or `Dec 8, 2027` when it is not this year. */
export function dayLabel(epochS: number, nowS = Date.now() / 1000): string {
  const d = new Date(epochS * 1000);
  const sameYear = d.getFullYear() === new Date(nowS * 1000).getFullYear();
  return formatDate(d, sameYear ? MONTH_DAY : MONTH_DAY_YEAR, siteLocale("US"));
}

/** `09:14` today, else `Dec 6, 09:14`: when a list shown from the mirror was read. */
export function seenLabel(epochS: number, nowS = Date.now() / 1000): string {
  const d = new Date(epochS * 1000);
  const today = new Date(nowS * 1000).toDateString() === d.toDateString();
  return today ? clock(d) : `${dayLabel(epochS, nowS)}, ${clock(d)}`;
}

/** The level as a tag says it: READ, CONTRIBUTE (the tag uppercases). */
export function levelLabel(level: RepoAccessLevel): string {
  if (level === "read") return t("artifactRepos.model.level.read");
  if (level === "contribute") return t("artifactRepos.model.level.contribute");
  return level ? level[0].toUpperCase() + level.slice(1) : "";
}

/** What a level lets the peer do, under the dialog's level control (frames 2 and 5). */
export function levelHint(level: RepoAccessLevel, product: string = STOCK_BRAND.name): string {
  if (level === "contribute") return t("artifactRepos.model.levelHint.contribute", { product });
  return t("artifactRepos.model.levelHint.read");
}

/** `Contribute lasts at most 90 days.` under Until (frame 5), from the server's bound; nothing for
 *  a level whose longest is a year or more (Read's choices already say it). */
export function longestNote(level: RepoAccessLevel, maxSeconds: number | undefined): string | null {
  if (!maxSeconds || maxSeconds <= 0 || maxSeconds >= 365 * DAY) return null;
  const days = Math.floor(maxSeconds / DAY);
  return t("artifactRepos.model.longest", { level: levelLabel(level), count: days, n: String(days) });
}

/** `1.6 GB left of 2 GB`: what a contributor's additions may still use (frame 5). */
export function storageLeftLabel(bytes: number, quota: number): string {
  return t("artifactRepos.model.storageLeft", {
    left: formatSize(Math.max(0, quota - bytes)),
    quota: formatSize(quota),
  });
}

/** The status line once access is given or changed: what the instance may now do, and until when.
 *  Kept as a message (`Said`), so a status line shown later reads in the language of that moment. */
export function accessGiven(
  peerName: string,
  level: RepoAccessLevel,
  repoName: string,
  expiresAt: number,
  nowS = Date.now() / 1000,
): Said {
  const values = {
    who: peerName || keep("artifactRepos.model.thatInstance"),
    repo: repoName,
    until: dayLabel(expiresAt, nowS),
  };
  return level === "contribute"
    ? keep("artifactRepos.model.accessGiven.contribute", values)
    : keep("artifactRepos.model.accessGiven.read", values);
}

/** {@link accessGiven} as text, in the current language. */
export function accessGivenLabel(
  peerName: string,
  level: RepoAccessLevel,
  repoName: string,
  expiresAt: number,
  nowS = Date.now() / 1000,
): string {
  return said(t, accessGiven(peerName, level, repoName, expiresAt, nowS));
}

export interface ExpiryChoice {
  id: string;
  label: string;
  seconds: number;
}

const daysLabel = (days: number) => t("artifactRepos.model.days", { count: days, n: String(days) });

// Labels are getters: read when shown, in the language of that moment.
const EXPIRY_CHOICES: ExpiryChoice[] = [
  {
    id: "7d",
    get label() {
      return daysLabel(7);
    },
    seconds: 7 * DAY,
  },
  {
    id: "30d",
    get label() {
      return daysLabel(30);
    },
    seconds: 30 * DAY,
  },
  {
    id: "90d",
    get label() {
      return daysLabel(90);
    },
    seconds: 90 * DAY,
  },
  {
    id: "1y",
    get label() {
      return t("artifactRepos.model.oneYear");
    },
    seconds: 365 * DAY,
  },
];

/** The "Until" choices for a level: 30 days, 90 days and 1 year for Read (frame 2), bounded by the
 *  server's longest for that level. When the longest is below every choice the longest itself is
 *  the one choice. 7 days is offered only where a level's longest is 90 days or less (frame 5). */
export function expiryChoices(maxSeconds: number | undefined): ExpiryChoice[] {
  const max = maxSeconds && maxSeconds > 0 ? maxSeconds : 365 * DAY;
  const pool = max <= 90 * DAY ? EXPIRY_CHOICES : EXPIRY_CHOICES.slice(1);
  const fit = pool.filter((c) => c.seconds <= max);
  if (fit.length) return fit;
  const days = Math.max(1, Math.floor(max / DAY));
  return [{ id: "max", label: daysLabel(days), seconds: max }];
}

/** The preselected choice: the server's default when it is one, else the longest under it. */
export function defaultExpiry(
  choices: ExpiryChoice[],
  defaultSeconds: number | undefined,
): ExpiryChoice {
  const exact = choices.find((c) => c.seconds === defaultSeconds);
  if (exact) return exact;
  const under = choices.filter((c) => defaultSeconds !== undefined && c.seconds <= defaultSeconds);
  return under[under.length - 1] ?? choices[0];
}

/** `shared with 2 instances` / `not shared yet`: a hosted row's sharing fact. */
export function sharedWithLabel(n: number): string {
  if (n <= 0) return t("artifactRepos.model.sharedNone");
  return t("artifactRepos.model.sharedWith", { count: n, n: String(n) });
}

/** `hosted by Stephan's lab`, or `hosted by a paired instance` when it has no name here. */
const hostedBy = (peerName: string | null | undefined) =>
  peerName
    ? t("artifactRepos.model.facts.hostedBy", { host: peerName })
    : t("artifactRepos.model.facts.hostedByUnnamed");

/** The facts line of a repository from a paired instance (frame 1). */
export function remoteFacts(r: RemoteRepo, nowS = Date.now() / 1000): string {
  const parts = [hostedBy(r.peer_name)];
  if (r.connected) parts.push(t("artifactRepos.model.facts.connected"));
  else
    parts.push(
      t("artifactRepos.model.facts.lastSeen", { ago: ago(r.seen_at, nowS) }),
      t("artifactRepos.model.facts.listFrom", { seen: seenLabel(r.seen_at, nowS) }),
    );
  parts.push(
    itemsLabel(r.items),
    t("artifactRepos.model.facts.accessUntil", { day: dayLabel(r.expires_at, nowS) }),
  );
  return parts.join(" · ");
}

/** Who added an item, from the host's word: the host by its name here, THIS BattleLab, or another
 *  instance (the host never names it). */
export function remoteAddedBy(
  by: RemoteAddedBy,
  hostName: string,
  product: string = STOCK_BRAND.name,
): string {
  if (by === "host") return hostName || t("artifactRepos.common.theHost");
  if (by === "you") return t("artifactRepos.model.addedBy.here", { product });
  return t("artifactRepos.model.addedBy.another");
}

/** A copy's progress, 0–100, never past 99 while it is still copying. */
export function copyPercent(copy: Pick<RemoteCopy, "done_bytes" | "total_bytes">): number {
  if (!copy.total_bytes || copy.total_bytes <= 0) return 0;
  const pct = Math.floor((copy.done_bytes / copy.total_bytes) * 100);
  return Math.min(99, Math.max(0, pct));
}

export type HereState =
  | { kind: "copied"; label: string; url: string; artifactId: string }
  | { kind: "copying"; label: string; percent: number }
  | { kind: "failed"; label: string; message: string }
  | { kind: "none"; label: string };

/** The HERE column (frame 4 and 6): the item's latest revision copied here, a copy in flight, a
 *  failed copy with the server's words, or nothing yet. */
export function hereState(item: Pick<RemoteRepoItem, "here" | "copy" | "revision">): HereState {
  if (item.here)
    return {
      kind: "copied",
      label: t("artifactRepos.model.here.copied", { rev: revLabel(item.revision) }),
      url: item.here.url,
      artifactId: item.here.artifact_id,
    };
  if (item.copy?.state === "copying") {
    const percent = copyPercent(item.copy);
    return {
      kind: "copying",
      label: t("artifactRepos.model.here.copying", { percent: String(percent) }),
      percent,
    };
  }
  if (item.copy?.state === "failed")
    return {
      kind: "failed",
      label: t("artifactRepos.model.here.failed"),
      message: item.copy.message || t("artifactRepos.model.here.failedFallback"),
    };
  return { kind: "none", label: t("artifactRepos.model.here.none") };
}

/** Whether any item is still copying: the page polls while one is. */
export const anyCopying = (items: readonly Pick<RemoteRepoItem, "copy" | "here">[]) =>
  items.some((i) => !i.here && i.copy?.state === "copying");

/** Settings → Peers' repositories line for one peer, or null when nothing is shared either way:
 *  `Repositories: you share design-assets (read) · they share test-reports with you`. */
export function peerReposLine(
  peerId: string,
  grants: readonly Pick<RepoGrant, "peer_id" | "repo_name" | "level">[],
  remotes: readonly Pick<RemoteRepo, "peer_id" | "name">[],
): string | null {
  const mine = grants
    .filter((g) => g.peer_id === peerId && g.repo_name)
    .map((g) =>
      t("artifactRepos.model.peerLine.share", {
        repo: g.repo_name,
        level: levelLabel(g.level).toLowerCase(),
      }),
    );
  const theirs = remotes.filter((r) => r.peer_id === peerId).map((r) => r.name);
  const parts: string[] = [];
  if (mine.length) parts.push(t("artifactRepos.model.peerLine.youShare", { repos: mine.join(", ") }));
  if (theirs.length)
    parts.push(t("artifactRepos.model.peerLine.theyShare", { repos: theirs.join(", ") }));
  return parts.length ? t("artifactRepos.model.peerLine.line", { parts: parts.join(" · ") }) : null;
}

/** The two lines that replace an artifact's engine and session when it is a copy from a paired
 *  instance's repository: `Copy from test-reports` and `hosted by Stephan's lab · r12`. */
export function copyProvenance(
  p: ArtifactProvenance,
  peerName: string | null | undefined,
): { title: string; sub: string } {
  const title = p.repo_name
    ? t("artifactRepos.model.provenance.from", { repo: p.repo_name })
    : t("artifactRepos.model.provenance.fromUnnamed");
  const host = hostedBy(peerName);
  return { title, sub: typeof p.rev === "number" ? `${host} · ${revLabel(p.rev)}` : host };
}

/** What a copy offers in place of a public share, in the current language, naming the product. */
export const noPublicCopy = (product: string = STOCK_BRAND.name) =>
  t("artifactRepos.model.noPublicCopy", { product });

/** The session keys `useArtifactNames` may resolve: a copy's `peer:<id>` is no session. */
export const isPeerCopyKey = (key: string) => key.startsWith("peer:");

// ── Contribute (#2347 P3) ────────────────────────────────────────────

/** The host's states, in the manual's words (docs/site/guide/artifact-repositories.md):
 *  sending, receiving, checking, then added or refused. `unknown`: the access ended before the
 *  host could be asked what became of it. */
export function offerStateLabel(state: RepoOfferState): string {
  switch (state) {
    case "sending":
      return t("artifactRepos.model.offer.sending");
    case "pulling":
      return t("artifactRepos.model.offer.pulling");
    case "judging":
      return t("artifactRepos.model.offer.judging");
    case "stored":
      return t("artifactRepos.model.offer.stored");
    case "refused":
      return t("artifactRepos.model.offer.refused");
    case "unknown":
      return t("artifactRepos.model.offer.unknown");
    default:
      return state;
  }
}

/** Still on its way: the host may yet store or refuse it. */
export const offerOpen = (state: RepoOfferState): boolean =>
  state === "sending" || state === "pulling" || state === "judging";

/** Whether any offer is still on its way: the page polls while one is. */
export const anyOfferOpen = (offers: readonly Pick<RepoOffer, "state">[]) =>
  offers.some((o) => offerOpen(o.state));

/** The line under an offer: what it became (added: the item and revision), or why not, in the
 *  server's words. Null while it is on its way. */
export function offerOutcome(
  offer: Pick<RepoOffer, "state" | "message" | "item_id" | "result_item" | "result_rev">,
  items: readonly Pick<RemoteRepoItem, "item_id" | "title">[],
  product: string = STOCK_BRAND.name,
): string | null {
  if (offer.state === "stored") {
    const rev = typeof offer.result_rev === "number" ? revLabel(offer.result_rev) : null;
    if (!offer.item_id)
      return rev
        ? t("artifactRepos.model.outcome.newItemRev", { rev })
        : t("artifactRepos.model.outcome.newItem");
    const target = items.find((i) => i.item_id === (offer.result_item || offer.item_id));
    if (target)
      return rev
        ? t("artifactRepos.model.outcome.revOf", { rev, title: target.title })
        : t("artifactRepos.model.outcome.newRevOf", { title: target.title });
    return rev
      ? t("artifactRepos.model.outcome.revOfItsItem", { rev })
      : t("artifactRepos.model.outcome.newRevOfItsItem");
  }
  if (offer.state === "refused")
    return offer.message || t("artifactRepos.model.outcome.refusedFallback");
  if (offer.state === "unknown")
    return offer.message || t("artifactRepos.model.outcome.unknownFallback", { product });
  return null;
}

/** An artifact this BattleLab may offer: its own, never a copy from another instance's
 *  repository (BattleLab does not pass copies on; the server refuses one as `imported`). */
export const isOfferable = (a: Pick<Artifact, "provenance">) => !a.provenance;
