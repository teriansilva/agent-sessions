/** What a Library card saves (#1611), shown verbatim: a playbook's or skill's files, the diff an
 *  edit makes against the version HQ read, or an automation's scope as the server renders it.
 *
 *  The content is fetched once from the card's own route, never polled with the conversation, and
 *  the server serves it only while the draft still matches what the card is bound to. Everything
 *  is TEXT: a file or an instruction is never rendered as markup. A long file is collapsed after
 *  `PREVIEW_LINES` with a "Show all" control; nothing is ever withheld before the operator taps
 *  Confirm, it is only folded. */
import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import { triggerWords } from "../../lib/automations";
import type { AskCanvasStart, AskCanvasState, AskImportRow, AskLibraryContent, AskMcpLink, AskOperationCard } from "../../types/api";
import c from "./AskCards.module.css";
import { libraryHref } from "./libraryHref";
import { automationPath, workflowPath } from "../../lib/routes";
import { WorkflowBlocks } from "../workflows/WorkflowBlocks";
import { goCommandWhere, goDisclaimer, goDependencyWords, goVersionWords, toolchainWords } from "../mcp/repoLinkModel";
import { useLibrarySaves } from "./libraryChanged";
import { ReliesList, SpecialistContent } from "./SpecialistContent";

const PREVIEW_LINES = 12;

/** A code-like value inside a sentence, as `<0>go.mod</0>`. */
const MONO = (s: string) => <span className={c.mono}>{s}</span>;

/** One long text, folded after PREVIEW_LINES until the operator unfolds it. */
function Folded({ text, testid }: { text: string; testid: string }) {
  const t = useT();
  const lines = text.split("\n");
  const [open, setOpen] = useState(false);
  const long = lines.length > PREVIEW_LINES;
  return (
    <>
      <div className={c.verbatim} data-testid={testid}>
        {long && !open ? lines.slice(0, PREVIEW_LINES).join("\n") : text}
      </div>
      {long ? (
        <button
          type="button"
          className={c.more}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          data-testid="ask-library-more"
        >
          {open ? t("hqLibrary.folded.less") : t("hqLibrary.folded.all", { n: String(lines.length) })}
        </button>
      ) : null}
    </>
  );
}

function DiffBody({ text }: { text: string }) {
  return (
    <div className={c.diff} data-testid="ask-library-diff">
      {text.split("\n").map((row, i) => {
        const tone = row.startsWith("+") ? c.add : row.startsWith("-") ? c.del : row.startsWith("@@") ? c.hunk : "";
        // The sign stays in the text: added and removed are told apart by + and −, not colour.
        return (
          <div key={i} className={tone}>
            {row || " "}
          </div>
        );
      })}
    </div>
  );
}

const formatSize = (n: number | null) =>
  n === null ? "—" : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;

/** Why a file stands out, in words: never a colour alone. Read at use time. */
const FLAG: Record<AskImportRow["flag"], { word: string; warn: boolean } | null> = {
  "": null,
  script: {
    get word() {
      return tr("hqLibrary.import.flag.script");
    },
    warn: false,
  },
  binary: {
    get word() {
      return tr("hqLibrary.import.flag.binary");
    },
    warn: true,
  },
  oversize: {
    get word() {
      return tr("hqLibrary.import.flag.oversize");
    },
    warn: true,
  },
  link: {
    get word() {
      return tr("hqLibrary.import.flag.link");
    },
    warn: true,
  },
  submodule: {
    get word() {
      return tr("hqLibrary.import.flag.submodule");
    },
    warn: true,
  },
  path: {
    get word() {
      return tr("hqLibrary.import.flag.path");
    },
    warn: true,
  },
};

/** A skill read from a repository link (#2145): the pinned source, every file in a table (a long
 *  path wraps inside its cell; size and lines keep their columns), the files verbatim, and the
 *  third-party caution directly above Save. A refused import shows what was read and flags each
 *  file it can't store; its reasons are the card's outcome line. */
function ImportBody({ content }: { content: Extract<AskLibraryContent, { kind: "import" }> }) {
  const t = useT();
  const scripts = content.rows.filter((r) => r.flag === "script").map((r) => r.path);
  const refused = content.refused.length > 0;
  return (
    <div data-testid="ask-import">
      <dl className={c.kv}>
        <dt>{t("hqLibrary.import.source")}</dt>
        <dd className={c.mono} data-testid="ask-import-source">
          {content.source}
        </dd>
      </dl>
      <div className={c.blockLabel}>{t("hqLibrary.import.files")}</div>
      <table className={c.ftab} data-testid="ask-import-files">
        <thead>
          <tr>
            <th scope="col">{t("hqLibrary.import.path")}</th>
            <th scope="col" className={c.num}>
              {t("hqLibrary.import.size")}
            </th>
            <th scope="col" className={c.num}>
              {t("hqLibrary.import.lines")}
            </th>
          </tr>
        </thead>
        <tbody>
          {content.rows.map((r) => {
            const flag = FLAG[r.flag];
            return (
              <tr key={r.path} data-testid="ask-import-row" data-flag={r.flag}>
                <td className={c.pathCell}>
                  {r.path}
                  {flag ? (
                    <span className={flag.warn ? c.flagWarn : c.flag}>
                      {flag.warn ? <TriangleAlert size={12} aria-hidden /> : null}
                      {flag.word}
                    </span>
                  ) : null}
                </td>
                <td className={c.num}>{formatSize(r.bytes)}</td>
                <td className={c.num}>{r.lines === null ? "—" : r.lines.toLocaleString("en")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {refused ? null : (
        <>
          <div className={c.blockLabel}>{t("hqLibrary.filesVerbatim")}</div>
          {content.files.map((f) => {
            const row = content.rows.find((r) => r.path === f.path);
            return (
              <div key={f.path} className={c.file}>
                <div className={c.fileHead}>
                  <span>{f.path}</span>
                  <span className={c.fileLines}>
                    {t("hqLibrary.import.fileMeta", {
                      size: formatSize(row?.bytes ?? null),
                      n: String(f.text.split("\n").length),
                    })}
                  </span>
                </div>
                <Folded text={f.text} testid="ask-library-file" />
              </div>
            );
          })}
          <div className={c.caution} role="note" data-testid="ask-import-caution">
            <TriangleAlert size={14} aria-hidden />
            <div>
              <strong>{t("hqLibrary.import.caution")}</strong>
              {scripts.length ? (
                <span>
                  {" "}
                  {rich(
                    t(
                      "hqLibrary.import.scripts",
                      protect({ count: scripts.length, scripts: scripts.join(", ") }),
                    ),
                    [(s) => <code>{s}</code>],
                  )}
                </span>
              ) : null}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** An MCP server from a repository link (#2353): the repository and commit, the package it
 *  declares, the registry record that names it, then the published release P1b reviewed — and the
 *  disclaimer last, directly above Register. Words only: nothing here is built into the request. */
function McpLinkBody({ link, server }: { link: AskMcpLink; server: string }) {
  const t = useT();
  if (link.kind === "go") return <GoLinkBody link={link} server={server} />;
  const kind = link.kind === "pypi" ? "PyPI" : "npm";
  return (
    <div data-testid="ask-mcp-link">
      <dl className={c.kv}>
        <dt>{t("hqLibrary.import.source")}</dt>
        <dd className={c.mono} data-testid="ask-mcp-link-source">
          {t("hqLibrary.mcp.at", { repository: link.repository, commit: link.commit })}
        </dd>
        <dt>{t("hqLibrary.mcp.declares")}</dt>
        <dd>
          {rich(
            t(
              "hqLibrary.mcp.declared",
              protect({ manifest: link.manifest, kind, package: link.package, version: link.version }),
            ),
            [MONO, MONO],
          )}
        </dd>
        <dt>{t("hqLibrary.mcp.registry")}</dt>
        <dd>
          {rich(t("hqLibrary.mcp.names", protect({ field: link.record_field, names: link.names })), [
            MONO,
            MONO,
          ])}
        </dd>
      </dl>
      <div className={c.blockLabel}>{t("hqLibrary.mcp.release")}</div>
      <dl className={c.kv}>
        <dt>{t("hqLibrary.mcp.package")}</dt>
        <dd className={c.mono}>
          {link.package} {link.version}
        </dd>
        <dt>{t("hqLibrary.mcp.registry")}</dt>
        <dd>{link.registry}</dd>
        {link.integrity ? (
          <>
            <dt>{t("hqLibrary.mcp.integrity")}</dt>
            <dd className={c.mono}>{t("hqLibrary.mcp.hash", { hash: link.integrity })}</dd>
          </>
        ) : null}
        <dt>{t("hqLibrary.mcp.dependencies")}</dt>
        <dd>{t("hqLibrary.mcp.pinned", { n: String(link.dependencies) })}</dd>
        <dt>{t("hqLibrary.mcp.installScripts")}</dt>
        <dd>
          {link.install_scripts
            ? t("hqLibrary.mcp.scriptsDeclared", { n: String(link.install_scripts) })
            : t("hqLibrary.mcp.noScripts")}
        </dd>
        {link.runs ? (
          <>
            <dt>{t("hqLibrary.mcp.runs")}</dt>
            <dd className={c.mono}>{link.runs}</dd>
          </>
        ) : null}
        {link.license ? (
          <>
            <dt>{t("hqLibrary.mcp.license")}</dt>
            <dd>{link.license}</dd>
          </>
        ) : null}
      </dl>
      <div className={c.blockLabel}>{t("hqLibrary.mcp.registers")}</div>
      <Folded text={server} testid="ask-library-file" />
      <div className={c.caution} role="note" data-testid="ask-mcp-disclaimer">
        <TriangleAlert size={14} aria-hidden />
        <div>
          <strong>{link.disclaimer || t("hqLibrary.mcp.disclaimer")}</strong>
        </div>
      </div>
    </div>
  );
}

/** A Go module from a repository link (#2427): the same facts as the wizard's Review — the module
 *  at the commit, its home (a mirror only at the same commit), the command, the Go it needs, the
 *  module hash, the dependencies in its build, the toolchain — and the build line last. */
function GoLinkBody({ link, server }: { link: AskMcpLink; server: string }) {
  const t = useT();
  return (
    <div data-testid="ask-mcp-link" data-kind="go">
      <dl className={c.kv}>
        <dt>{t("hqLibrary.import.source")}</dt>
        <dd className={c.mono} data-testid="ask-mcp-link-source">
          {t("hqLibrary.mcp.at", { repository: link.repository, commit: link.commit })}
        </dd>
        <dt>{t("hqLibrary.mcp.declares")}</dt>
        <dd>{rich(t("hqLibrary.go.declared", protect({ package: link.package })), [MONO, MONO])}</dd>
        {link.home ? (
          <>
            <dt>{t("hqLibrary.go.home")}</dt>
            <dd>
              {rich(
                link.mirror
                  ? t("hqLibrary.go.homeMirror", protect({ home: link.home }))
                  : t("hqLibrary.go.homeItself", protect({ home: link.home })),
                [MONO],
              )}
            </dd>
          </>
        ) : null}
      </dl>
      <div className={c.blockLabel}>{t("hqLibrary.go.module")}</div>
      <dl className={c.kv}>
        <dt>{t("hqLibrary.go.moduleLabel")}</dt>
        <dd className={c.mono}>{link.package}</dd>
        <dt>{t("hqLibrary.go.version")}</dt>
        <dd>
          <span className={c.mono}>{link.version}</span> · {goVersionWords({ ref: link.ref ?? "", version: link.version })}
        </dd>
        <dt>{t("hqLibrary.go.command")}</dt>
        <dd>
          <span className={c.mono}>{link.entrypoint}</span> · {goCommandWhere(link.command, link.package)}
        </dd>
        {link.go ? (
          <>
            <dt>{t("hqLibrary.go.needs")}</dt>
            <dd>{t("hqLibrary.go.needsGo", { version: link.go })}</dd>
          </>
        ) : null}
        {link.integrity ? (
          <>
            <dt>{t("hqLibrary.go.hash")}</dt>
            <dd>{rich(t("hqLibrary.go.verified", protect({ hash: link.integrity })), [MONO])}</dd>
          </>
        ) : null}
        <dt>{t("hqLibrary.mcp.dependencies")}</dt>
        <dd>{goDependencyWords(link.dependencies)}</dd>
        <dt>{t("hqLibrary.go.toolchain")}</dt>
        <dd className={c.mono}>
          {toolchainWords(link.toolchain ? { version: link.toolchain, sha256: "", platform: "" } : undefined)}
        </dd>
      </dl>
      <div className={c.blockLabel}>{t("hqLibrary.mcp.registers")}</div>
      <Folded text={server} testid="ask-library-file" />
      <div className={c.caution} role="note" data-testid="ask-mcp-disclaimer">
        <TriangleAlert size={14} aria-hidden />
        <div>
          <strong>{link.disclaimer || goDisclaimer()}</strong>
        </div>
      </div>
    </div>
  );
}

/** What an automation card's status means, read at use time. */
const STATUS_LINE: Record<string, string> = {
  get off() {
    return tr("hqLibrary.automation.statusOff");
  },
  get enabled() {
    return tr("hqLibrary.automation.statusEnabled");
  },
  get enable() {
    return tr("hqLibrary.automation.statusEnable");
  },
};

/** `onShown(true)` once the operator can see exactly what the card saves — and only then may the
 *  card offer Confirm (#1611 review): a digest proves the bytes didn't change, not that they were
 *  shown. A transient failure offers Retry; a 409 (the draft changed) never re-enables Confirm.
 *
 *  `watch` (#1938): what the content is DERIVED from besides the draft — a playbook card's list
 *  of specialists reads the store and the conversation's other cards, and a specialist card marks
 *  a pin that moved — so it is read again when `watch` changes. What is on screen stays until the
 *  new read lands; a failed re-read keeps it (the draft itself never changes). `stale`: the card
 *  is out of date, said above the values it was made with. */
export function LibraryContent({
  id,
  onShown,
  watch = "",
  stale = false,
}: {
  id: string;
  /** `canvas`: where a playbook card's draft belongs (#3047). */
  onShown: (shown: boolean, canvas?: AskCanvasState) => void;
  watch?: string;
  stale?: boolean;
}) {
  const t = useT();
  const [content, setContent] = useState<AskLibraryContent | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const has = useRef(false);
  const saves = useLibrarySaves();
  useEffect(() => {
    // Confirm starts disabled (the card's own `shown` is false) and an error never enabled it,
    // so a retry has nothing to reset here.
    let live = true;
    api.askProposalContent(id).then(
      (body) => {
        if (!live) return;
        has.current = true;
        setContent(body);
        onShown(true, "canvas" in body ? body.canvas : undefined);
      },
      (e: unknown) => {
        if (!live || has.current) return;
        setRetryable(!(e instanceof ApiError && e.status === 409));
        setError(
          e instanceof ApiError && e.status === 409
            ? keep("hqLibrary.content.changed")
            : keep("hqLibrary.content.unreadable"),
        );
      },
    );
    return () => {
      live = false;
    };
  }, [id, attempt, onShown, watch, saves]);
  if (error) {
    return (
      <div className={c.note} role="alert" data-testid="ask-library-error">
        <span>{said(t, error)}</span>
        {retryable ? (
          <button
            type="button"
            className={c.ghost}
            onClick={() => {
              setError(null);
              setAttempt((n) => n + 1);
            }}
            data-testid="ask-library-retry"
          >
            {t("hqLibrary.content.retry")}
          </button>
        ) : null}
      </div>
    );
  }
  if (!content) {
    return (
      <div className={c.note} data-testid="ask-library-loading">
        <span>{t("hqLibrary.content.loading")}</span>
      </div>
    );
  }
  if (content.kind === "import") return <ImportBody content={content} />;
  if (content.kind === "mcp_link") return <McpLinkBody link={content.link} server={content.server} />;
  if (content.kind === "specialist") return <SpecialistContent content={content} stale={stale} />;
  if (content.kind === "text") {
    return content.text ? (
      <div className={c.file}>
        <Folded text={content.text} testid="ask-forge-text" />
      </div>
    ) : (
      <div className={c.quiet} data-testid="ask-forge-no-text">
        {t("hqLibrary.forge.noText")}
      </div>
    );
  }
  // The specialists a playbook relies on (#1938) sit above its files; the note under them says
  // what saving does not do.
  const relies = content.kind === "files" || content.kind === "diff" ? content.relies : undefined;
  const reliesList = relies?.length ? <ReliesList rows={relies} /> : null;
  const reliesNote = relies?.length ? (
    <div className={c.quiet} role="note" data-testid="ask-relies-note">
      {t("hqLibrary.relies.note")}
    </div>
  ) : null;
  const outsideNote =
    (content.kind === "files" || content.kind === "diff") && content.outside ? (
      <div className={c.quiet} role="note" data-testid="ask-drawn-outside">
        {t("canvas.hq.outside")}
      </div>
    ) : null;
  if (content.kind === "files") {
    return (
      <div data-testid="ask-library-files">
        {reliesList}
        <div className={c.blockLabel}>{t("hqLibrary.filesVerbatim")}</div>
        {content.files.map((f) => (
          <div key={f.path} className={c.file}>
            <div className={c.fileHead}>
              <span>{f.path}</span>
              <span className={c.fileLines}>
                {f.text === null
                  ? t("hqLibrary.files.notText")
                  : t("hqLibrary.files.lines", { n: String(f.text.split("\n").length) })}
              </span>
            </div>
            {f.text !== null ? <Folded text={f.text} testid="ask-library-file" /> : null}
          </div>
        ))}
        {outsideNote}
        {reliesNote}
      </div>
    );
  }
  if (content.kind === "diff") {
    return (
      <div data-testid="ask-library-changes">
        {reliesList}
        {content.starts ? <DrawnStarts starts={content.starts} /> : null}
        {content.diff.length ? <div className={c.blockLabel}>{t("hqLibrary.diff.label")}</div> : null}
        {content.diff.map((d) => (
          <div key={d.path} className={c.file}>
            <div className={c.fileHead}>
              <span>{d.path}</span>
              <span className={c.fileLines}>
                {d.status} · +{d.added} −{d.removed}
              </span>
            </div>
            {d.diff ? <DiffBody text={d.diff} /> : null}
          </div>
        ))}
        {content.starts?.some((s) => s.op === "add") ? (
          <div className={c.quiet} role="note" data-testid="ask-drawn-off">
            {t("hqLibrary.canvas.drawn")}
          </div>
        ) : null}
        {outsideNote}
        {reliesNote}
      </div>
    );
  }
  if (content.kind === "flow") return <FlowContent content={content} />;
  if (content.kind === "workflow") return <WorkflowContent content={content} />;
  return (
    <div data-testid="ask-library-automation">
      {content.name || content.changed.length ? (
        <dl className={c.kv} data-testid="ask-library-settings">
          {content.name ? (
            <>
              <dt>{t("hqLibrary.automation.name")}</dt>
              <dd>{content.name}</dd>
            </>
          ) : null}
          {content.changed.length ? (
            <>
              <dt>{t("hqLibrary.counts.label")}</dt>
              <dd>{content.changed.join(", ")}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <ul className={c.scope} aria-label={t("hqLibrary.automation.scope")}>
        {content.scope_lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {content.widened.length ? (
        <div className={c.note} role="note" data-testid="ask-library-widened">
          <span>{t("hqLibrary.automation.widened", { what: content.widened.join("; ") })}</span>
        </div>
      ) : null}
      {content.instruction ? (
        <>
          <div className={c.blockLabel}>{t("hqLibrary.automation.instruction")}</div>
          <Folded text={content.instruction} testid="ask-library-instruction" />
        </>
      ) : null}
      {STATUS_LINE[content.status] ? (
        <div className={c.statusLine} data-testid="ask-library-status">
          {STATUS_LINE[content.status]}
        </div>
      ) : null}
    </div>
  );
}

const answerText = (v: string | string[] | undefined) =>
  Array.isArray(v) ? (v.length ? v.join("\n") : tr("hqLibrary.workflow.none")) : v || tr("hqLibrary.workflow.none");

/** A gallery card (#2731): the setup form's confirmation. What HQ filled in, by the item's own
 *  questions (and, for a mission item, the project it runs in); "What this sets up", the same
 *  block list the setup form shows, each block new or yours already; and what it will do in the
 *  installer's own lines. A card proposed after HQ read untrusted text says so above the
 *  answers. */
function WorkflowContent({ content }: { content: Extract<AskLibraryContent, { kind: "workflow" }> }) {
  const t = useT();
  return (
    <div data-testid="ask-workflow">
      {content.after_untrusted ? (
        <div className={c.caution} role="note" data-testid="ask-workflow-untrusted">
          <TriangleAlert size={14} aria-hidden />
          <div>
            {rich(t("hqLibrary.workflow.untrusted"), [(s) => <strong>{s}</strong>])}
          </div>
        </div>
      ) : null}
      <div className={c.blockLabel}>{t("hqLibrary.workflow.answers")}</div>
      <dl className={c.kv} data-testid="ask-workflow-answers">
        {content.answers.map((a, i) => (
          <div key={i} className={c.answer} data-testid="ask-workflow-answer">
            <dt>{a.label}</dt>
            <dd>
              <span className={c.answerValue}>{answerText(a.value)}</span>
            </dd>
          </div>
        ))}
        {content.project ? (
          <div className={c.answer} data-testid="ask-workflow-project">
            <dt>{t("hqLibrary.workflow.project")}</dt>
            <dd>
              <span className={c.answerValue}>{content.project.name}</span>
            </dd>
          </div>
        ) : null}
      </dl>
      {content.blocks.length ? (
        <>
          <div className={c.blockLabel}>{t("hqLibrary.workflow.setsUp")}</div>
          <WorkflowBlocks blocks={content.blocks} places label={t("hqLibrary.workflow.setsUp")} />
        </>
      ) : null}
      <div className={c.blockLabel}>{t("hqLibrary.workflow.willDo")}</div>
      <ul className={c.scope} aria-label={t("hqLibrary.workflow.willDo")} data-testid="ask-workflow-lines">
        {content.lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/** A mission card's flow (#2152): every step in order, who does it, and an agent step's role —
 *  the skills it needs and its MINIMUM grade, which the Team card fills from the specialists. */
function FlowContent({ content }: { content: Extract<AskLibraryContent, { kind: "flow" }> }) {
  const t = useT();
  const local = content.source === "mission_local";
  return (
    <div data-testid="ask-mission-flow">
      <div className={c.flowHead}>
        <span className={c.blockLabel}>{local ? t("hqLibrary.flow.local") : t("hqLibrary.flow.procedure")}</span>
        <span className={c.flowChip} data-testid="ask-mission-flow-source">
          <i aria-hidden="true" />
          {local ? t("hqLibrary.flow.localChip") : t("hqLibrary.flow.deployedChip")}
        </span>
      </div>
      <div className={c.flowTitle} data-testid="ask-mission-flow-title">
        {content.title}
        {content.playbook ? <span className={c.flowDim}> · {content.playbook}</span> : null}
      </div>
      <ol className={c.flowSteps} aria-label={t("hqLibrary.flow.steps")}>
        {content.steps.map((st, i) => (
          <li key={i} className={c.flowStep} data-testid="ask-mission-flow-step">
            <span className={c.flowN} aria-hidden="true">
              {String(i + 1).padStart(2, "0")}
            </span>
            <span className={c.flowWhat}>
              <span className={c.flowStepTitle}>{st.title}</span>
              {/* Everything the agent will be told, verbatim and whole (#2152 review). */}
              {st.brief ? (
                <span className={c.flowBrief} data-testid="ask-mission-flow-brief">
                  {st.brief}
                </span>
              ) : null}
              {(st.prompts ?? []).map((p, k) => (
                <span key={k} className={c.flowBrief} data-testid="ask-mission-flow-prompt">
                  {p}
                </span>
              ))}
              {st.checklist?.length ? (
                <span className={c.flowBrief} data-testid="ask-mission-flow-done">
                  {t("hqLibrary.flow.doneMeans", { what: st.checklist.join("; ") })}
                </span>
              ) : null}
              {st.distinct_from?.length ? (
                <span className={c.flowBrief} data-testid="ask-mission-flow-distinct">
                  {t("hqLibrary.flow.distinct", { steps: st.distinct_from.join(", ") })}
                </span>
              ) : null}
              {st.memory && st.memory !== "none" ? (
                <span className={c.flowBrief} data-testid="ask-mission-flow-memory">
                  {t("hqLibrary.flow.memory", { memory: st.memory })}
                </span>
              ) : null}
              {st.outputs?.length ? (
                <span className={c.flowBrief}>{t("hqLibrary.flow.handsOn", { outputs: st.outputs.join(", ") })}</span>
              ) : null}
              {st.rework ? (
                <span className={c.flowBrief}>
                  {t("hqLibrary.flow.rework", { count: st.rework, n: String(st.rework) })}
                </span>
              ) : null}
            </span>
            <span
              className={st.actor === "operator" ? c.flowRoleOp : c.flowRole}
              data-testid="ask-mission-flow-role"
            >
              {st.actor === "operator"
                ? t("hqLibrary.flow.you")
                : st.actor === "agent"
                  ? [
                      st.skills.length ? st.skills.join(", ") : t("hqLibrary.flow.anySpecialist"),
                      st.min_grade ? t("hqLibrary.flow.minGrade", { grade: st.min_grade }) : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : t("hqLibrary.flow.note")}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Where a settled gallery card leads (#2731). Set up: the automation, which is the truth from
 *  then on. Stopped part-way or still running: the setup itself, which offers Continue setup and
 *  forwards to the automation once it is finished. */
export function OpenWorkflow({ card }: { card: AskOperationCard }) {
  const t = useT();
  const made = card.workflow;
  if (!made) return null;
  if (card.state === "done")
    return (
      <Link className={c.libraryLink} to={automationPath(made.automation_id)} data-testid="ask-workflow-open">
        {t("hqLibrary.open.automation")}
      </Link>
    );
  if (card.state !== "partly_done" && card.state !== "unconfirmed") return null;
  return (
    <Link className={c.libraryLink} to={workflowPath(made.id)} data-testid="ask-workflow-continue">
      {card.state === "partly_done" ? t("hqLibrary.open.continue") : t("hqLibrary.open.setup")}
    </Link>
  );
}

/** The starts a change holds, in the words the canvas has for them (#3047). */
function DrawnStarts({ starts }: { starts: AskCanvasStart[] }) {
  const t = useT();
  if (!starts.length) return null;
  const when = (s: AskCanvasStart) => {
    if (!s.trigger) return "";
    const words = triggerWords(s.trigger);
    if (s.trigger.kind === "webhook") return s.webhook || words.label;
    return s.trigger.kind === "manual" ? words.label : words.detail;
  };
  return (
    <>
      <div className={c.blockLabel}>{t("canvas.hq.starts")}</div>
      <ul className={c.scope} data-testid="ask-drawn-starts">
        {starts.map((s) => {
          const label =
            s.op === "add"
              ? t("canvas.hq.groupNew")
              : s.op === "remove"
                ? t("canvas.hq.groupRemoved")
                : t("canvas.hq.groupChanged");
          const names = [s.name, s.new_name, when(s), s.project].filter(Boolean).join(" · ");
          return <li key={s.ref}>{t("canvas.hq.line", { label, names })}</li>;
        })}
      </ul>
    </>
  );
}

/** What the Library holds where a playbook card belongs (#3047), when it is not what HQ read. */
export function CanvasNote({ canvas, drawn = false }: { canvas: AskCanvasState; drawn?: boolean }) {
  const t = useT();
  if (canvas.state === "open") return null;
  return (
    <div className={c.note} role="status" data-testid="ask-canvas-note" data-state={canvas.state}>
      <span>
        {canvas.state === "saved"
          ? t("hqLibrary.canvas.saved")
          : canvas.new
            ? t("hqLibrary.canvas.taken", { id: canvas.id })
            : drawn
              ? t("hqLibrary.canvas.movedDrawn")
              : t("hqLibrary.canvas.moved")}
      </span>
      {canvas.state === "saved" ? <OpenInLibrary saved={{ kind: "playbook", id: canvas.id }} /> : null}
    </div>
  );
}

export function OpenInLibrary({ saved }: { saved: NonNullable<AskOperationCard["library"]> }) {
  const t = useT();
  return (
    <Link className={c.libraryLink} to={libraryHref(saved)} data-testid="ask-library-open">
      {t("hqLibrary.open.library")}
    </Link>
  );
}
