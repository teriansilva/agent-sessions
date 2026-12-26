/** Library → MCP servers (#2163 P1c): the small pieces the index, the wizard and a server page share —
 *  a status LED with its words, the project squares, the "what happens next" list, the check report,
 *  and the review facts with the third-party caution. */
import { useState, type CSSProperties, type ReactNode } from "react";
import { Check, RefreshCw, ShieldAlert, X } from "lucide-react";

import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { McpCheckRow, McpReviewFacts } from "../../types/mcp";
import { stepLabel, urlHost, verdict, when, type Tone } from "./mcpModel";
import type { ProjectInfo } from "./mcpData";
import { GoFacts } from "./RepoLink";
import styles from "./mcp.module.css";

const LED: Record<Tone, string> = { up: "up", att: "att", down: "down", idle: "idle" };

export function StateWords({
  tone,
  words,
  testId,
  className = "",
}: {
  tone: Tone;
  words: ReactNode;
  testId?: string;
  className?: string;
}) {
  return (
    <span className={`${styles.state} ${styles[tone] ?? ""} ${className}`.trim()} data-testid={testId} data-tone={tone}>
      <span className={`hud-led ${LED[tone]}`} aria-hidden="true" />
      <span>{words}</span>
    </span>
  );
}

/** One square per project: its own colour where the server is on, an outline where it is off. The
 *  words beside them carry the meaning; the squares only echo it. */
export function ProjectSquares({ projects, on }: { projects: ProjectInfo[]; on: (id: string) => boolean }) {
  if (!projects.length) return null;
  return (
    <span className={styles.squares} aria-hidden="true">
      {projects.slice(0, 12).map((p) => (
        <i key={p.id} className={on(p.id) ? undefined : styles.off} style={{ "--pc": p.color } as CSSProperties} />
      ))}
    </span>
  );
}

export function ProjectSquare({ color }: { color?: string }) {
  return <span className={styles.sq} aria-hidden="true" style={color ? ({ "--pc": color } as CSSProperties) : undefined} />;
}

/** The add wizard's five steps, each with what it does. */
const nextSteps = (t: ReturnType<typeof useT>): [string, string][] => [
  [t("mcp.next.source"), t("mcp.next.sourceText")],
  [t("mcp.next.review"), t("mcp.next.reviewText")],
  [t("mcp.next.settings"), t("mcp.next.settingsText")],
  [t("mcp.next.check"), t("mcp.next.checkText")],
  [t("mcp.next.enable"), t("mcp.next.enableText")],
];

/** `sourceNote` replaces what Source says (a repository link IS read at Source, #2353); `items`
 *  replaces the whole list (Update from source's three steps, #2427). */
export function WhatHappensNext({
  current,
  sourceNote,
  items: given,
}: {
  current: number;
  sourceNote?: string;
  items?: [string, string][];
}) {
  const t = useT();
  const items = given ?? nextSteps(t);
  return (
    <ol className={styles.next}>
      {items.map(([b, text], i) => (
        <li key={b} className={i === current ? styles.cur : undefined} aria-current={i === current ? "step" : undefined}>
          <span>
            <b>{b}</b> — {i === 0 && sourceNote ? sourceNote : text}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function Caution({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.caution} role="note" data-testid="mcp-caution">
      <ShieldAlert size={18} aria-hidden="true" />
      <div>
        <b>{title}</b>
        {children}
      </div>
    </div>
  );
}

/** What a package review found: everything that decides trust, in one list. */
export function ReviewFacts({ facts }: { facts: McpReviewFacts }) {
  const t = useT();
  const s = facts.source;
  if (s.kind === "go") return <GoFacts review={facts} />; // a Go module is built, not installed (#2427)
  const pkg = s.kind === "remote" ? null : s;
  return (
    <dl className={styles.kv} data-testid="mcp-review-facts">
      {pkg && (
        <>
          <dt>{t("mcp.facts.package")}</dt>
          <dd className={styles.mono}>{pkg.package}</dd>
          <dt>{t("mcp.facts.exactVersion")}</dt>
          <dd className={styles.mono}>{pkg.version}</dd>
        </>
      )}
      <dt>{t("mcp.facts.registry")}</dt>
      <dd>{facts.registry}</dd>
      <dt>{t("mcp.facts.integrity")}</dt>
      <dd className={styles.mono}>{facts.integrity || "—"}</dd>
      <dt>{t("mcp.facts.dependencies")}</dt>
      <dd>
        {s.kind === "pypi"
          ? t("mcp.facts.dependenciesHashes", { n: String(facts.dependencies) })
          : t("mcp.facts.dependenciesIntegrity", { n: String(facts.dependencies) })}
      </dd>
      <dt>{t("mcp.facts.installScripts")}</dt>
      <dd>
        <StateWords tone="idle" words={t("mcp.facts.neverRun")} />
        {facts.install_scripts_declared.length
          ? t("mcp.facts.scriptsSkipped", { scripts: facts.install_scripts_declared.join(" / ") })
          : t("mcp.facts.scriptsNone")}
      </dd>
      <dt>{t("mcp.facts.command")}</dt>
      <dd className={styles.mono}>{facts.runs}</dd>
      {facts.entrypoints.length > 1 && (
        <>
          <dt>{t("mcp.facts.entrypoints")}</dt>
          <dd className={styles.mono}>{facts.entrypoints.join(", ")}</dd>
        </>
      )}
      {facts.license && (
        <>
          <dt>{t("mcp.facts.license")}</dt>
          <dd>{facts.license}</dd>
        </>
      )}
      <dt>{t("mcp.facts.lock")}</dt>
      <dd className={styles.mono}>{facts.lock_digest}</dd>
    </dl>
  );
}

export function RemoteFacts({ url }: { url: string }) {
  const t = useT();
  const brand = useBrand();
  return (
    <dl className={styles.kv} data-testid="mcp-review-facts">
      <dt>{t("mcp.facts.url")}</dt>
      <dd className={styles.mono}>{url}</dd>
      <dt>{t("mcp.facts.host")}</dt>
      <dd className={styles.mono}>{urlHost(url)}</dd>
      <dt>{t("mcp.facts.transport")}</dt>
      <dd>{t("mcp.facts.remoteTransport")}</dd>
      <dt>{t("mcp.facts.install")}</dt>
      <dd>{t("mcp.facts.remoteInstall", { product: brand.name })}</dd>
    </dl>
  );
}

/** One check's report: the verdict, each step with its LED and evidence, the tool list behind a
 *  toggle, and the actions the caller passes. `project` names whose credentials it checked; none
 *  means the shared ones. */
export function CheckReport({
  row,
  project,
  actions,
}: {
  row: McpCheckRow;
  project?: string;
  actions?: ReactNode;
}) {
  const t = useT();
  const [showTools, setShowTools] = useState(false);
  const v = verdict(row);
  const steps = row.steps.filter((s) => s.step !== "stderr");
  const stderr = row.steps.find((s) => s.step === "stderr");
  return (
    <div className={styles.face} data-testid="mcp-check-report" data-outcome={row.outcome}>
      <p className={`${styles.verdict} ${styles[v.tone] ?? ""}`} role="status">
        <span className={`hud-led ${v.tone}`} aria-hidden="true" />
        <b>{v.words}</b>
        <span>
          {row.outcome === "passed"
            ? project === undefined
              ? t("mcp.report.worksShared")
              : t("mcp.report.worksProject", { project })
            : v.sub}
        </span>
        <span className={styles.mono}>{when(row.at)}</span>
      </p>
      <ol className={styles.checks}>
        {steps.map((s, i) => {
          const tools = s.step === "tools" && s.ok && row.tools.length > 0;
          return (
            <li key={`${s.step}-${i}`} className={s.ok ? undefined : styles.bad} data-step={s.step}>
              <span className={`hud-led ${s.ok ? "up" : "down"}`} aria-hidden="true" />
              <span className={styles.n}>{String(i + 1).padStart(2, "0")}</span>
              <span className={styles.label}>{stepLabel(s.step)}</span>
              <span className={styles.what}>
                {s.ok ? s.detail : <span className={styles.detailBad}>{s.detail}</span>}
                {tools && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className={styles.linkBtn}
                      aria-expanded={showTools}
                      onClick={() => setShowTools((x) => !x)}
                    >
                      {showTools ? t("mcp.report.hideList") : t("mcp.report.showList")}
                    </button>
                    {showTools && (
                      <ul className={styles.toolList} aria-label={t("mcp.report.tools")}>
                        {row.tools.map((tool) => (
                          <li key={tool}>{tool}</li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </span>
              <span className={styles.res}>
                {s.ok ? <Check size={12} aria-hidden="true" /> : <X size={12} aria-hidden="true" />}{" "}
                {s.ok ? t("mcp.report.ok") : t("mcp.report.failed")}
              </span>
            </li>
          );
        })}
      </ol>
      {stderr && (
        <details>
          <summary className={styles.note}>{t("mcp.report.stderr")}</summary>
          <span className={styles.detailBad}>{stderr.detail}</span>
        </details>
      )}
      {actions && <div className={styles.btnRow}>{actions}</div>}
    </div>
  );
}

export function RunAgainLabel({ busy, label }: { busy: boolean; label?: string }) {
  const t = useT();
  return (
    <>
      <RefreshCw size={14} aria-hidden="true" />
      {busy ? t("mcp.report.checking") : (label ?? t("mcp.report.runAgain"))}
    </>
  );
}
