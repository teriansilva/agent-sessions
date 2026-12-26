/** Deep links to a shared repository and its items (#2709). Pure, so the rules are unit-tested.
 *
 *  **Host side: the link it copies.** `<grantee's browser base><receiver route>`. The route names
 *  the HOST by its own federation fingerprint (`host_peer_id`), which is the id every receiver
 *  files it under, and the repository and item by id, never by name, so a rename changes nothing.
 *  The browser base comes from the grantee's direct endpoint (the server derives it); without one
 *  (relay-only, unknown) the link is the path alone, to paste after that operator's own address.
 *  A link is an address, not a capability: the receiver's sign-in and grant decide.
 *
 *  **Receiver side: the item page's state**, from the local read (`RemoteRepoItemView`) and the
 *  last open's failure code. */
import type { RemoteOpenCode, RemoteRepoItemView, RepoAccessList } from "../../types/remoteRepos";
import { t } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { peerRepoItemPath, peerRepoPath } from "../../lib/routes";

/** One link a host can copy, for one grantee. */
export interface PeerLink {
  grantId: string;
  peerName: string;
  /** The same name kept as a message: the instance's own name as it came, or the catalog's
   *  "a paired instance", so a notice naming it follows the language. */
  peer?: Said;
  /** What is copied: a full URL, or the path alone when `pathOnly`. */
  text: string;
  pathOnly: boolean;
}

/** The path a receiver opens: the repository, or one of its items. */
export function peerLinkPath(hostPeerId: string, repoId: string, itemId?: string): string {
  return itemId ? peerRepoItemPath(hostPeerId, repoId, itemId) : peerRepoPath(hostPeerId, repoId);
}

/** A browser base the server sent, re-checked here: http(s) only, no query or fragment, no
 *  trailing slash. Anything else reads as unknown, so the link is copied as a path. */
export function cleanBase(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.search || url.hash) return null;
  if (url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** One link per instance with live access to `repoId`, in the order of Who has access. Empty
 *  when nobody has access, or when this BattleLab has no fingerprint to name itself by. */
export function peerLinks(
  access: RepoAccessList | null,
  repoId: string,
  itemId?: string,
): PeerLink[] {
  if (!access?.host_peer_id) return [];
  const path = peerLinkPath(access.host_peer_id, repoId, itemId);
  return access.grants
    .filter((g) => g.repo_id === repoId && g.state === "live")
    .map((g) => {
      const base = cleanBase(g.link_base);
      return {
        grantId: g.grant_id,
        peerName: g.peer_name || t("artifacts.peerLink.aPairedInstance"),
        peer: g.peer_name || keep("artifacts.peerLink.aPairedInstance"),
        text: base ? `${base}${path}` : path,
        pathOnly: !base,
      };
    });
}

/** What the page says once a link is copied, kept as a message (put into words where shown). */
export function copiedMessage(link: PeerLink, what: "repository" | "item"): Said {
  const peer = link.peer ?? link.peerName;
  if (link.pathOnly) return keep("artifacts.peerLink.pathCopied", { peer });
  return what === "repository"
    ? keep("artifacts.peerLink.copiedRepository", { peer })
    : keep("artifacts.peerLink.copiedItem", { peer });
}

/** What the page says once a link is copied, in the current language. */
export function copiedLabel(link: PeerLink, what: "repository" | "item"): string {
  return said(t, copiedMessage(link, what));
}

/** The state of the item page (mockup R1–R7). */
export type ItemPageState =
  | { kind: "loading" }
  | { kind: "unpaired" }
  | { kind: "copying"; done: number; total: number }
  | { kind: "ready"; artifactId: string; rev: number | null }
  | { kind: "kept"; artifactId: string; rev: number; copiedAt: number }
  | { kind: "no_access" }
  | { kind: "gone" }
  | { kind: "offline" }
  | { kind: "failed"; code: RemoteOpenCode; message: string };

/** The page's state from the local read, the last open's failure (null = none, or not yet
 *  tried) and the last open's finished copy (`opened`: the open answered `done`, so the latest
 *  revision is here even when the read names neither the item nor a copy, #2709 review). A copy
 *  in flight wins; then a copy of the item's latest revision; then the failure (with the kept
 *  copy where access ended). Offline, the page offers a kept copy beside it. */
export function itemPageState(
  view: RemoteRepoItemView | null,
  failure: { code: RemoteOpenCode; message: string } | null,
  opened: { artifactId: string } | null = null,
): ItemPageState {
  if (!view) return { kind: "loading" };
  if (!view.paired) return { kind: "unpaired" };
  if (view.copy?.state === "copying")
    return { kind: "copying", done: view.copy.done_bytes, total: view.copy.total_bytes };
  if (view.item?.here)
    return { kind: "ready", artifactId: view.item.here.artifact_id, rev: view.item.revision };
  if (view.copy?.state === "done" && view.copy.artifact_id)
    return { kind: "ready", artifactId: view.copy.artifact_id, rev: view.item?.revision ?? null };
  if (opened && !failure)
    return { kind: "ready", artifactId: opened.artifactId, rev: view.item?.revision ?? null };
  const code = failure?.code ?? (view.copy?.state === "failed" ? view.copy.error : null);
  const kept = view.kept;
  const keptState = kept
    ? ({ kind: "kept", artifactId: kept.artifact_id, rev: kept.rev, copiedAt: kept.copied_at } as const)
    : null;
  if (code === "unpaired") return { kind: "unpaired" };
  if (code === "no_access") return keptState ?? { kind: "no_access" };
  if (code === "gone") return keptState ?? { kind: "gone" };
  if (code === "peer_offline") return { kind: "offline" };
  if (code)
    return {
      kind: "failed",
      code,
      message: failure?.message || view.copy?.message || t("artifacts.peerLink.copyUnfinished"),
    };
  return { kind: "loading" };
}

/** Whether the page should read again soon: a copy runs, or the host is away (it comes back). */
export function pollMs(state: ItemPageState): number | null {
  if (state.kind === "copying" || state.kind === "loading") return 1500;
  if (state.kind === "offline") return 5000;
  return null;
}
