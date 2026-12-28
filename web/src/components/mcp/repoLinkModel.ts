/** A server from a repository link (#2353): the pure parts the wizard, the server page and HQ's card
 *  share. The server decides everything that matters (`mcp_gitsource`); these only say it. */
import { STOCK_BRAND } from "../../app/brand";
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import type {
  McpDeclared,
  McpGoRelease,
  McpLinkFacts,
  McpOrigin,
  McpPackageRelease,
  McpResolveProgress,
  McpReviewFacts,
  McpToolchain,
} from "../../types/mcp";
import { suggestName } from "./mcpModel";
import { asIs } from "../../lib/i18n/asIs";

/** `https://host/owner/repo`, an optional `.git` and trailing `/`. Nothing else is a root link. */
const ROOT = /^https:\/\/[^/\s?#@]+\/[^/\s?#]+\/[^/\s?#]+?(?:\.git)?\/?$/i;

/** Why a typed link can't be read, before asking the server ("" when it looks like a root link).
 *  The server checks again; this only saves a round trip for the obvious cases. */
export function linkError(raw: string): string {
  const url = raw.trim();
  if (!url) return tr("mcpModel.repo.link.empty");
  if (!/^https:\/\//i.test(url)) return tr("mcpModel.repo.link.https");
  if (/\/(?:-\/)?(?:tree|blob|src)\//.test(url)) return tr("mcpModel.repo.link.tree");
  if (!ROOT.test(url)) return tr("mcpModel.repo.link.root");
  return "";
}

/** The comparison form of a link: host lowercased, `.git` and trailing `/` dropped. */
export function normalizeLink(raw: string): string {
  let url = raw.trim();
  for (;;) {
    const next = url.replace(/\/+$/, "").replace(/\.git$/i, "");
    if (next === url) break;
    url = next;
  }
  const m = /^(https?):\/\/([^/]+)(.*)$/i.exec(url);
  return m ? `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3]}` : url;
}

/** `host/owner/repo` of a link (what the panels show). */
export function linkDisplay(raw: string): string {
  return normalizeLink(raw).replace(/^https?:\/\//i, "");
}

/** `github.com/owner/repo @ 3f2a9c1`. */
export function originSaid(origin: McpOrigin): string {
  return `${linkDisplay(origin.url)} @ ${origin.commit.slice(0, 7)}`;
}

/** A name for the server from the repository's own name, like the package kinds' suggestion. */
export function nameFromLink(raw: string): string {
  if (linkError(raw)) return "";
  const repo = normalizeLink(raw).split("/").pop() ?? "";
  return suggestName({ kind: "npm", package: repo, version: "" });
}

/** The Go build line (#2427). The server sends its own (`disclaimer`); this is only the fallback,
 *  in the language active when it is shown. */
export const goDisclaimer = (): string => tr("mcpModel.repo.go.disclaimer");

/** The English of {@link goDisclaimer} (the server's `mcp_gitsource.GO_DISCLAIMER`); every page
 *  shows {@link goDisclaimer}. */
export const GO_DISCLAIMER = asIs(
  "Built from this commit with the Go toolchain. No install scripts run; every download is verified against sum.golang.org.",
);

/** What a manifest declares, in words. A Go module's version is the module proxy's (never go.mod's),
 *  so a `go.mod` names only the module. */
export const declaredWords = (d: McpDeclared) =>
  d.kind === "go"
    ? tr("mcpModel.repo.declared.go", { module: d.package || tr("mcpModel.repo.declared.noModule") })
    : `${d.kind === "npm" ? "npm" : "PyPI"} ${d.package || tr("mcpModel.repo.declared.noName")} ${
        d.version || (d.dynamic ? tr("mcpModel.repo.declared.dynamic") : tr("mcpModel.repo.declared.noVersion"))
      }`;

export type RowState = "done" | "running" | "waiting";
export interface ResolveRow {
  key: "commit" | "manifest" | "release" | "repository" | "review";
  label: string;
  what: string;
  state: RowState;
}

const ORDER: ResolveRow["key"][] = ["commit", "manifest", "release", "repository", "review"];

/** The progress rows of a running resolution: everything before its step done, its step running,
 *  the rest waiting. What each row says fills in as the facts arrive. */
export function resolveRows(p: McpResolveProgress, installedCommit = ""): ResolveRow[] {
  const rows = p.kind === "go" ? goRows(p) : packageRows(p);
  // Update from source (#2427): the head just read beside the commit the server was added from.
  if (installedCommit && p.commit)
    rows[0].what = tr("mcpModel.repo.rows.withInstalled", { what: rows[0].what, commit: installedCommit.slice(0, 7) });
  return rows;
}

function packageRows(p: McpResolveProgress): ResolveRow[] {
  const at = ORDER.indexOf(p.step ?? "commit");
  const pkg = p.package ? `${p.kind === "pypi" ? "PyPI" : "npm"} ${p.package} ${p.version ?? ""}`.trim() : "";
  const what: Record<ResolveRow["key"], string> = {
    commit: commitWhat(p),
    manifest:
      p.manifest && p.package
        ? `${p.manifest} → ${p.package} ${p.version ?? ""}`.trim()
        : tr("mcpModel.repo.rows.manifestWaiting"),
    release: pkg ? tr("mcpModel.repo.rows.releaseExact", { package: pkg }) : tr("mcpModel.repo.rows.releaseWaiting"),
    repository: tr("mcpModel.repo.rows.repository"),
    review: tr("mcpModel.repo.rows.review"),
  };
  const labels: Record<ResolveRow["key"], string> = {
    commit: tr("mcpModel.repo.rows.commitLabel"),
    manifest: tr("mcpModel.repo.rows.manifestLabel"),
    release: tr("mcpModel.repo.rows.releaseLabel"),
    repository: tr("mcpModel.repo.rows.repositoryLabel"),
    review: tr("mcpModel.repo.rows.lockLabel"),
  };
  return ORDER.map((key, i) => ({
    key,
    label: labels[key],
    what: what[key],
    state: i < at ? "done" : i === at ? "running" : "waiting",
  }));
}

const commitWhat = (p: McpResolveProgress) =>
  p.commit ? tr("mcpModel.repo.rows.commitHead", { commit: p.commit.slice(0, 7) }) : tr("mcpModel.repo.rows.commitWaiting");

/** The same five steps for a Go module (#2427): `release` is the module at this commit from the
 *  module proxy (the first Go link also downloads the toolchain then), `repository` the proof that
 *  the proxy's commit for it is the link's own. */
function goRows(p: McpResolveProgress): ResolveRow[] {
  const at = ORDER.indexOf(p.step ?? "commit");
  const what: Record<ResolveRow["key"], string> = {
    commit: commitWhat(p),
    manifest: p.package ? `go.mod → ${p.package}` : tr("mcpModel.repo.rows.goModWaiting"),
    release:
      at === 2
        ? tr("mcpModel.repo.rows.goToolchain")
        : p.version
          ? p.package
            ? tr("mcpModel.repo.rows.goModule", { module: p.package, version: p.version })
            : tr("mcpModel.repo.rows.goModuleUnnamed", { version: p.version })
          : tr("mcpModel.repo.rows.goModuleWaiting"),
    repository: tr("mcpModel.repo.rows.goCommitMatch"),
    review: tr("mcpModel.repo.rows.goReview"),
  };
  const labels: Record<ResolveRow["key"], string> = {
    commit: tr("mcpModel.repo.rows.commitLabel"),
    manifest: tr("mcpModel.repo.rows.manifestLabel"),
    release: tr("mcpModel.repo.rows.moduleLabel"),
    repository: tr("mcpModel.repo.rows.commitMatchLabel"),
    review: tr("mcpModel.repo.rows.reviewLabel"),
  };
  return ORDER.map((key, i) => ({
    key,
    label: labels[key],
    what: what[key],
    state: i < at ? "done" : i === at ? "running" : "waiting",
  }));
}

export const isGoRelease = (r: McpLinkFacts["release"] | undefined): r is McpGoRelease =>
  !!r && typeof (r as McpGoRelease).module === "string";
export const isPackageRelease = (r: McpLinkFacts["release"] | undefined): r is McpPackageRelease =>
  !!r && typeof (r as McpPackageRelease).record_field === "string";

/** "the tag at this commit" when the proxy found a tag pointing at it; else a pseudo-version. */
export function goVersionWords(release: Pick<McpGoRelease, "ref" | "version"> | undefined): string {
  if (release?.ref?.startsWith("refs/tags/")) return tr("mcpModel.repo.go.tag");
  return tr("mcpModel.repo.go.pseudo");
}

/** Where the command a Go review found lives: the module root, or its path under the module. */
export function goCommandWhere(command: string | undefined, module: string): string {
  if (!command || command === module) return tr("mcpModel.repo.go.moduleRoot");
  return command.startsWith(`${module}/`) ? command.slice(module.length + 1) : command;
}

/** `go1.27.4 · BattleLab’s own, sha256-verified · cgo off`. */
export function toolchainWords(t: McpToolchain | undefined, product: string = STOCK_BRAND.name): string {
  if (!t?.version) return tr("mcpModel.repo.go.toolchain", { product });
  return tr("mcpModel.repo.go.toolchainVersion", { version: t.version.replace(/^go/, ""), product });
}

/** The dependency row: the modules in the build `go install` uses, each authenticated. */
export function goDependencyWords(n: number): string {
  return tr("mcpModel.repo.go.dependencies", { count: n, n: String(n) });
}

/** A Go review's facts, or null for an npm / PyPI one. */
export const goReview = (r: McpReviewFacts | null | undefined) => (r && r.source.kind === "go" ? r : null);

/** What a refusal offers instead, when there is something better to say than "try another link".
 *  It goes by the refusal's `code` (#2933). A server older than this page sends none: then its
 *  English words are matched, for one release. */
export function refusalHint(
  details: McpLinkFacts | null | undefined,
  error: string,
  product: string = STOCK_BRAND.name,
  code?: string | null,
): string {
  const goModule = details?.found?.length === 1 && details.found[0].kind === "go" ? details.found[0].package : "";
  const coded = typeof code === "string";
  const several = coded ? code === "several_commands" || code === "module_several_commands" : /several commands/i.test(error);
  if (several) return tr("mcpModel.repo.refusal.severalCommands", { product });
  const proxy = coded ? code.startsWith("module_proxy_") : /module proxy/i.test(error);
  if (goModule && proxy) return tr("mcpModel.repo.refusal.mirror", { module: goModule });
  if ((details?.found?.length ?? 0) > 1) return tr("mcpModel.repo.refusal.several");
  const unpublished = coded ? code === "no_published_release" : /no published release/i.test(error);
  if (unpublished) return tr("mcpModel.repo.refusal.unpublished", { product });
  return "";
}

/** A refusal's words as a sentence ("npm" keeps its own lowercase spelling). */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  const s = /^npm\b/.test(t) ? t : t[0].toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

// ---- Update from source (#2427) ---------------------------------------------------------------

type Versioned = { kind: string; version?: string };
const versionOf = (s: Versioned | undefined) => (s && "version" in s ? (s.version ?? "") : "");

/** "Already up to date at v3.3.0 (9c3fa38)". */
export function upToDateWords(source: Versioned, origin: McpOrigin): string {
  const v = versionOf(source);
  const commit = origin.commit.slice(0, 7);
  return v ? tr("mcpModel.repo.update.upToDate", { version: v, commit }) : tr("mcpModel.repo.update.upToDateUnversioned", { commit });
}

/** What the server page says once an update is installed: the new install needs its own check.
 *  Kept: the page it lands on shows it as its notice. */
export function updatedFlashSaid(source: Versioned): Said {
  const v = versionOf(source);
  return v ? keep("mcpModel.repo.update.updated", { version: v }) : keep("mcpModel.repo.update.updatedUnversioned");
}

/** {@link updatedFlashSaid}, said in the active language. */
export const updatedFlash = (source: Versioned): string => said(tr, updatedFlashSaid(source));

/** The integrity the server's CURRENT source was installed with (the "old" side of the hash row),
 *  or "" when that source isn't installed (nothing to compare against). */
export function installedIntegrity(
  installed: { integrity?: string; source?: unknown } | null | undefined,
  previous: unknown,
): string {
  if (!installed?.integrity) return "";
  return JSON.stringify(installed.source) === JSON.stringify(previous) ? installed.integrity : "";
}

/** The three steps of Update from source, said for the kind it is (a Go module is BUILT). When the
 *  link is already up to date nothing changes, so Check says the existing check still counts. */
export function updateSteps(name: string, link: string, kind: string, upToDate: boolean): [string, string][] {
  const go = kind === "go";
  return [
    [tr("mcpModel.server.next.source"), tr("mcpModel.repo.steps.source", { name, link: linkDisplay(link) })],
    [tr("mcpModel.server.next.review"), go ? tr("mcpModel.repo.steps.reviewGo") : tr("mcpModel.repo.steps.reviewPackage")],
    [
      tr("mcpModel.server.next.check"),
      upToDate
        ? tr("mcpModel.repo.steps.checkUpToDate", { name })
        : go
          ? tr("mcpModel.repo.steps.checkBuild", { name })
          : tr("mcpModel.repo.steps.checkInstall", { name }),
    ],
  ];
}
