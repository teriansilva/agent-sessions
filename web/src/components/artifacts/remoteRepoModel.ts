/** Shared repositories between paired instances (#2347 P2): the pure wording the Repositories tab,
 *  a host repository's access section, the Give access dialog, a peer's repository page and
 *  Settings → Peers share. Nothing here reads the DOM or the network. */
import type { ArtifactProvenance } from "../../types/artifacts";
import type {
  RemoteAddedBy,
  RemoteCopy,
  RemoteRepo,
  RemoteRepoItem,
  RepoAccessLevel,
  RepoGrant,
} from "../../types/remoteRepos";
import { ago, revLabel } from "./artifactModel";
import { itemsLabel } from "./repoModel";

const DAY = 86400;
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayYear = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** `Feb 22`, or `Dec 8, 2027` when it is not this year. */
export function dayLabel(epochS: number, nowS = Date.now() / 1000): string {
  const d = new Date(epochS * 1000);
  const sameYear = d.getFullYear() === new Date(nowS * 1000).getFullYear();
  return (sameYear ? monthDay : monthDayYear).format(d);
}

/** `09:14` today, else `Dec 6, 09:14`: when a list shown from the mirror was read. */
export function seenLabel(epochS: number, nowS = Date.now() / 1000): string {
  const d = new Date(epochS * 1000);
  const today = new Date(nowS * 1000).toDateString() === d.toDateString();
  return today ? clock.format(d) : `${dayLabel(epochS, nowS)}, ${clock.format(d)}`;
}

/** The level as a tag says it: READ, CONTRIBUTE (the tag uppercases). */
export function levelLabel(level: RepoAccessLevel): string {
  if (level === "read") return "Read";
  if (level === "contribute") return "Contribute";
  return level ? level[0].toUpperCase() + level.slice(1) : "";
}

/** What a level lets the peer do, under the dialog's level control. */
export function levelHint(level: RepoAccessLevel): string {
  if (level === "contribute")
    return "Contribute: also add new items and new revisions. A peer never deletes anything; only you do.";
  return "Read: list the items and copy them. A peer never deletes anything; only you do.";
}

export interface ExpiryChoice {
  id: string;
  label: string;
  seconds: number;
}

const EXPIRY_CHOICES: ExpiryChoice[] = [
  { id: "7d", label: "7 days", seconds: 7 * DAY },
  { id: "30d", label: "30 days", seconds: 30 * DAY },
  { id: "90d", label: "90 days", seconds: 90 * DAY },
  { id: "1y", label: "1 year", seconds: 365 * DAY },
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
  return [{ id: "max", label: `${days} ${days === 1 ? "day" : "days"}`, seconds: max }];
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
  if (n <= 0) return "not shared yet";
  return `shared with ${n} ${n === 1 ? "instance" : "instances"}`;
}

/** The facts line of a repository from a paired instance (frame 1). */
export function remoteFacts(r: RemoteRepo, nowS = Date.now() / 1000): string {
  const parts = [`hosted by ${r.peer_name || "a paired instance"}`];
  if (r.connected) parts.push("connected");
  else parts.push(`last seen ${ago(r.seen_at, nowS)}`, `showing the list from ${seenLabel(r.seen_at, nowS)}`);
  parts.push(itemsLabel(r.items), `access until ${dayLabel(r.expires_at, nowS)}`);
  return parts.join(" · ");
}

/** Who added an item, from the host's word: the host by its name here, THIS BattleLab, or another
 *  instance (the host never names it). */
export function remoteAddedBy(by: RemoteAddedBy, hostName: string): string {
  if (by === "host") return hostName || "the host";
  if (by === "you") return "this BattleLab";
  return "another instance";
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

const FAILED_FALLBACK = "The copy could not be finished. Nothing was stored; try again.";

/** The HERE column (frame 4 and 6): the item's latest revision copied here, a copy in flight, a
 *  failed copy with the server's words, or nothing yet. */
export function hereState(item: Pick<RemoteRepoItem, "here" | "copy" | "revision">): HereState {
  if (item.here)
    return {
      kind: "copied",
      label: `copied ${revLabel(item.revision)}`,
      url: item.here.url,
      artifactId: item.here.artifact_id,
    };
  if (item.copy?.state === "copying") {
    const percent = copyPercent(item.copy);
    return { kind: "copying", label: `copying ${percent}%`, percent };
  }
  if (item.copy?.state === "failed")
    return { kind: "failed", label: "Copy failed", message: item.copy.message || FAILED_FALLBACK };
  return { kind: "none", label: "not copied" };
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
    .map((g) => `${g.repo_name} (${levelLabel(g.level).toLowerCase()})`);
  const theirs = remotes.filter((r) => r.peer_id === peerId).map((r) => r.name);
  const parts: string[] = [];
  if (mine.length) parts.push(`you share ${mine.join(", ")}`);
  if (theirs.length) parts.push(`they share ${theirs.join(", ")} with you`);
  return parts.length ? `Repositories: ${parts.join(" · ")}` : null;
}

/** The two lines that replace an artifact's engine and session when it is a copy from a paired
 *  instance's repository: `Copy from test-reports` and `hosted by Stephan's lab · r12`. */
export function copyProvenance(
  p: ArtifactProvenance,
  peerName: string | null | undefined,
): { title: string; sub: string } {
  const title = p.repo_name ? `Copy from ${p.repo_name}` : "Copy from a paired instance's repository";
  const host = `hosted by ${peerName || "a paired instance"}`;
  return { title, sub: typeof p.rev === "number" ? `${host} · ${revLabel(p.rev)}` : host };
}

/** What a copy offers in place of a public share. */
export const NO_PUBLIC_COPY =
  "BattleLab doesn't share copies from another instance's repository publicly; the files belong to that instance's operator.";

/** The session keys `useArtifactNames` may resolve: a copy's `peer:<id>` is no session. */
export const isPeerCopyKey = (key: string) => key.startsWith("peer:");
