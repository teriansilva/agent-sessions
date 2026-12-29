/** A server from a repository link (#2353): what the wizard's Review shows while the link is read,
 *  when it is refused, and once it resolved; and the display-only origin on the server page.
 *
 *  The words are the server's (`mcp_gitsource`): the commit is the default branch's head when it was
 *  read, the registry's repository record is a consistency check, and the release installed is the
 *  PUBLISHED one — "not built from this commit" is said wherever the origin is. A Go module (#2427)
 *  is the exception: it IS built from the commit, and its identity is the module proxy's commit for
 *  it equalling the link's — the server's own disclaimer says so, and the Go block replaces the
 *  release block. Update from source (#2427) shows the same panels old → new. */
import { Fragment, type ReactNode } from "react";
import { Check, Info, Link2, X } from "lucide-react";

import { useBrand } from "../../app/brand";
import { protect, rich } from "../../lib/i18n/rich";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type {
  McpLinkFacts,
  McpOrigin,
  McpPrevious,
  McpResolveProgress,
  McpReviewFacts,
  McpSource,
} from "../../types/mcp";
import { Loader } from "../hud/Loader";
import {
  declaredWords,
  GO_DISCLAIMER,
  goCommandWhere,
  goDisclaimer,
  goDependencyWords,
  goVersionWords,
  isGoRelease,
  isPackageRelease,
  linkDisplay,
  originSaid,
  refusalHint,
  resolveRows,
  sentence,
  toolchainWords,
} from "./repoLinkModel";
import styles from "./mcp.module.css";

export { GO_DISCLAIMER };

const LED = { done: "up", running: "", waiting: "idle" } as const;

/** A package registry's own name (a name, the same in every language). */
const registryName = (kind: string) => (kind === "npm" ? "npm" : "PyPI");

/** `old → new` when they differ, else just the value. `full` shows the whole new value below. */
export function Change({ old, now, short = (v: string) => v }: { old?: string; now: string; short?: (v: string) => string }) {
  const t = useT();
  if (!old || old === now) return <span className={styles.mono}>{short(now)}</span>;
  return (
    <span className={styles.change} data-testid="mcp-change">
      <span className={`${styles.mono} ${styles.old}`}>{short(old)}</span>
      <span aria-label={t("mcpWizard.repo.becomes")}> → </span>
      <b className={styles.mono}>{short(now)}</b>
    </span>
  );
}

/** Reading the link: a polled operation, stoppable. Nothing is registered or built meanwhile. */
export function ResolveProgress({
  link,
  progress,
  onStop,
  installedCommit,
  note,
}: {
  link: string;
  progress: McpResolveProgress;
  onStop: () => void;
  /** Update from source: the commit the server was added from, beside the head just read. */
  installedCommit?: string;
  /** Replaces the note under the rows. */
  note?: ReactNode;
}) {
  const t = useT();
  const brand = useBrand();
  const go = progress.kind === "go";
  return (
    <>
      <Loader kind="steps" label={t("mcpWizard.repo.reading", { link: linkDisplay(link) })} />
      <ol
        className={styles.checks}
        aria-label={t("mcpWizard.repo.readingLink")}
        data-testid="mcp-resolve-rows"
        data-kind={progress.kind ?? ""}
      >
        {resolveRows(progress, installedCommit).map((r, i) => (
          <li key={r.key} data-state={r.state} data-row={r.key}>
            <span className={`hud-led ${LED[r.state]}`} aria-hidden="true" />
            <span className={styles.n}>{String(i + 1).padStart(2, "0")}</span>
            <span className={styles.label}>{r.label}</span>
            <span className={styles.what}>{r.what}</span>
            <span className={`${styles.res} ${r.state === "done" ? "" : styles.resQuiet}`}>
              {r.state === "done" ? (
                <>
                  <Check size={12} aria-hidden="true" /> {t("mcpWizard.repo.done")}
                </>
              ) : r.state === "running" ? (
                go && r.key === "release" ? t("mcpWizard.repo.downloading") : t("mcpWizard.repo.readingRow")
              ) : (
                t("mcpWizard.repo.waiting")
              )}
            </span>
          </li>
        ))}
      </ol>
      <p className={styles.note} data-testid="mcp-op-note">
        {note ?? (go ? t("mcpWizard.repo.readNoteGo", { product: brand.name }) : t("mcpWizard.repo.readNote"))}
      </p>
      <div className={styles.btnRow}>
        <button type="button" className={styles.ghost} onClick={onStop} data-testid="mcp-resolve-stop">
          <X size={14} aria-hidden="true" />
          {t("mcpWizard.repo.stop")}
        </button>
      </div>
    </>
  );
}

/** A link that can't be installed safely, in words — amber, never red: nothing failed and nothing
 *  was registered. What was read before the refusal is listed, and the retry action goes back. */
export function LinkRefusal({
  error,
  details,
  code,
  onRetry,
  title,
  retryLabel,
}: {
  /** The server's words, or ours kept. */
  error: Said;
  details: McpLinkFacts | null | undefined;
  /** What was refused, by name (#2933); absent from an older server. */
  code?: string;
  onRetry: () => void;
  title?: string;
  retryLabel?: string;
}) {
  const t = useT();
  const brand = useBrand();
  // The hint goes by the refusal's code; without one (an older server) it matches the server's
  // words only, and ours (kept) never name what it looks for.
  const hint = refusalHint(details, typeof error === "string" ? error : "", brand.name, code);
  const found = details?.found ?? [];
  return (
    <>
      <div className={`${styles.alert} ${styles.alertWarn}`} role="alert" data-testid="mcp-link-refused">
        <h2>
          <span className="hud-led att" aria-hidden="true" />
          {title ?? t("mcpWizard.repo.refusedTitle")}
        </h2>
        <p>{sentence(said(t, error))}</p>
        {details?.repository && (
          <dl className={styles.kv}>
            <dt>{t("mcpWizard.repo.read")}</dt>
            <dd className={styles.mono}>
              {details.repository}
              {details.commit ? ` @ ${details.commit.slice(0, 7)}` : ""}
            </dd>
            {found.map((d, i) => (
              <Fragment key={d.manifest}>
                <dt>{i === 0 ? t("mcpWizard.repo.found") : ""}</dt>
                <dd>
                  <span>
                    <span className={styles.mono}>{d.manifest}</span> → {declaredWords(d)}
                  </span>
                </dd>
              </Fragment>
            ))}
          </dl>
        )}
        <div className={styles.btnRow}>
          <button type="button" className={styles.ghost} onClick={onRetry} data-testid="mcp-link-retry">
            <Link2 size={14} aria-hidden="true" />
            {retryLabel ?? t("mcpWizard.repo.tryAnother")}
          </button>
        </div>
      </div>
      {hint && <p className={styles.note}>{hint}</p>}
    </>
  );
}

/** Where a resolved link's package comes from, the server's disclaimer (the Go build line for a Go
 *  module), then the label over the facts below it. `previous` (Update from source) shows the commit
 *  old → new and names the link as the one the server was added from. */
export function OriginFacts({
  resolution,
  previous,
}: {
  resolution: { facts: McpLinkFacts; origin: McpOrigin; disclaimer: string; source: McpSource };
  previous?: McpPrevious;
}) {
  const t = useT();
  const { facts, origin } = resolution;
  const d = facts.declared;
  const go = resolution.source.kind === "go";
  const release = facts.release;
  return (
    <div className={styles.origin} data-testid="mcp-review-origin">
      <p className="nj-label">{t("mcpWizard.repo.fromRepository")}</p>
      <dl className={styles.kv}>
        <dt>{t("mcpWizard.rows.repositoryLabel")}</dt>
        <dd>
          {previous ? (
            <>
              <span className={styles.mono}>{linkDisplay(origin.url)}</span>
              <span>{t("mcpWizard.repo.addedFrom")}</span>
            </>
          ) : (
            <span className={styles.mono}>{originSaid(origin)}</span>
          )}
        </dd>
        <dt>{t("mcpWizard.rows.commitLabel")}</dt>
        <dd className={styles.stack}>
          {previous && previous.origin.commit !== origin.commit ? (
            <Change old={previous.origin.commit} now={origin.commit} short={(c) => c.slice(0, 7)} />
          ) : null}
          <span className={styles.mono}>{origin.commit}</span>
          <span>{t("mcpWizard.repo.headWhenRead")}</span>
        </dd>
        {d && (
          <>
            <dt>{t("mcpWizard.repo.declares")}</dt>
            <dd>
              {d.kind === "go" ? (
                <span>
                  {rich(t("mcpWizard.repo.declaresGo", protect({ manifest: d.manifest, module: d.package })), [
                    (x) => <span className={styles.mono}>{x}</span>,
                    (x) => <span className={styles.mono}>{x}</span>,
                  ])}
                </span>
              ) : (
                <span>
                  <span className={styles.mono}>{d.manifest}</span> → {registryName(d.kind)}{" "}
                  <span className={styles.mono}>{d.package}</span> {d.version}
                </span>
              )}
            </dd>
          </>
        )}
        {!go && isPackageRelease(release) && (
          <>
            <dt>{t("mcpWizard.repo.registryRecord")}</dt>
            <dd>
              <span>
                {rich(
                  t(
                    "mcpWizard.repo.recordNames",
                    protect({ field: release.record_field || "repository", names: release.names ?? facts.repository }),
                  ),
                  [(x) => <span className={styles.mono}>{x}</span>, (x) => <span className={styles.mono}>{x}</span>],
                )}
              </span>
            </dd>
          </>
        )}
      </dl>
      <div className={styles.caution} role="note" data-testid="mcp-origin-disclaimer">
        <Info size={18} aria-hidden="true" />
        <div className={styles.disclaimer}>
          {resolution.disclaimer || (go ? goDisclaimer() : t("mcpWizard.repo.disclaimer"))}
        </div>
      </div>
      <p className="nj-label">
        {go
          ? previous
            ? t("mcpWizard.repo.goModuleChange")
            : t("mcpWizard.repo.goModule")
          : previous
            ? t("mcpWizard.repo.releaseChange")
            : t("mcpWizard.repo.release")}
      </p>
    </div>
  );
}

/** A Go module's facts (#2427): the module, its version (the tag at this commit or a pseudo-version),
 *  its home and the mirror note, the command it builds, the Go it needs, the module hash, the
 *  dependencies in its build and the toolchain that builds it. `previous` shows version and hash
 *  old → new (Update from source). */
export function GoFacts({
  review,
  facts,
  previous,
}: {
  review: McpReviewFacts;
  facts?: McpLinkFacts | null;
  previous?: { version?: string; integrity?: string };
}) {
  const t = useT();
  const brand = useBrand();
  const src = review.source;
  if (src.kind !== "go") return null;
  const release = isGoRelease(facts?.release) ? facts!.release : undefined;
  const needs = review.go || release?.go || "";
  return (
    <dl className={styles.kv} data-testid="mcp-review-facts" data-kind="go">
      <dt>{t("mcpWizard.rows.moduleLabel")}</dt>
      <dd className={styles.mono}>{src.package}</dd>
      <dt>{t("mcp.server.version")}</dt>
      <dd>
        <span>
          <Change old={previous?.version} now={src.version} />
          {release ? ` · ${goVersionWords(release)}` : ""}
        </span>
      </dd>
      {release?.home && (
        <>
          <dt>{t("mcpWizard.go.home")}</dt>
          <dd className={styles.stack}>
            <span className={styles.mono}>{release.home}</span>
            <span data-testid="mcp-go-home-note">
              {release.mirror ? t("mcpWizard.go.homeMirror") : t("mcpWizard.go.homeLink")}
            </span>
          </dd>
        </>
      )}
      <dt>{t("mcp.facts.command")}</dt>
      <dd>
        <span>
          <span className={styles.mono}>{review.entrypoint}</span> · {goCommandWhere(review.command, src.package)}
        </span>
      </dd>
      {needs && (
        <>
          <dt>{t("mcpWizard.go.needsLabel")}</dt>
          <dd>{t("mcpWizard.go.needs", { version: needs })}</dd>
        </>
      )}
      <dt>{t("mcpWizard.go.hash")}</dt>
      <dd>
        <span>
          <Change
            old={previous?.integrity}
            now={review.integrity}
            short={previous?.integrity && previous.integrity !== review.integrity ? (h) => `${h.slice(0, 10)}…` : undefined}
          />{" "}
          {t("mcpWizard.go.hashVerified")}
        </span>
      </dd>
      <dt>{t("mcp.facts.dependencies")}</dt>
      <dd data-testid="mcp-go-deps">{goDependencyWords(review.dependencies)}</dd>
      <dt>{t("mcpWizard.go.toolchainLabel")}</dt>
      <dd>
        <span className={styles.mono}>{toolchainWords(review.toolchain, brand.name)}</span>
      </dd>
    </dl>
  );
}

/** The server page's Settings → Source: the source and the origin, display only. A Go module's
 *  source is never typed in, so its note says how it changes: Update from source. */
export function OriginNote({ origin, source }: { origin: McpOrigin; source: McpSource }) {
  const t = useT();
  const go = source.kind === "go";
  return (
    <div className={styles.origin} data-testid="mcp-source-origin">
      <dl className={styles.kv}>
        {go ? (
          <>
            <dt>{t("mcp.list.colSource")}</dt>
            <dd>
              <span>
                {source.kind} · <span className={styles.mono}>{source.package}</span>{" "}
                <span className={styles.mono}>{source.version}</span>
              </span>
            </dd>
          </>
        ) : source.kind !== "remote" ? (
          <>
            <dt>{t("mcp.facts.package")}</dt>
            <dd>
              <span>
                <span className={styles.mono}>{source.package}</span> · {registryName(source.kind)}
              </span>
            </dd>
          </>
        ) : null}
        <dt>{t("mcpWizard.repo.origin")}</dt>
        <dd>
          <span>
            {rich(t("mcpWizard.repo.originFrom", protect({ origin: originSaid(origin) })), [
              (x) => <span className={styles.mono}>{x}</span>,
            ])}
          </span>
        </dd>
      </dl>
      {go ? (
        <p className={styles.note}>
          {rich(t("mcpWizard.repo.noteGo", protect({ disclaimer: goDisclaimer() })), [(x) => <b>{x}</b>])}
        </p>
      ) : (
        <p className={styles.note}>{t("mcpWizard.repo.notePackage", { disclaimer: t("mcpWizard.repo.disclaimer") })}</p>
      )}
    </div>
  );
}
