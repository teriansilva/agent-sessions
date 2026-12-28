/** Library → MCP servers → one server → Update from source (#2427): a repository-link server's OWN
 *  link read again, at its default branch's head, on the app's one wizard shell — Source · Review ·
 *  Check.
 *
 *  - **Reading** is the same polled, stoppable operation as adding a link (the server takes the link
 *    from its record, never from here). Nothing changes meanwhile.
 *  - **Review** shows what changes, old → new (version, commit, module hash or release integrity),
 *    with the same facts as adding it — or "Already up to date at <version> (<commit>)" and nothing
 *    to apply.
 *  - **Install** applies the reading (`PATCH {resolution_id}`: the server replaces source and origin
 *    together, fenced to what was read), then installs exactly the reviewed `review_id` (polled),
 *    then lands on the server's Projects tab: the new install needs its own passing check. A 409
 *    (the server changed since its link was read) offers Update again; a 404 (the reading is gone)
 *    reads the link again.
 *  - **The hint can be ahead of the head** (#2431): the "newer version" hint reads the registry,
 *    this reads the repository's default branch. When they differ, Review says so and still names
 *    the version it would actually install (`lagWords`). */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, RefreshCw } from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MCP_ID_RE, MCP_PATH, mcpServerPath } from "../lib/routes";
import type {
  McpLinkFacts,
  McpResolveProgress,
  McpServerDetail,
  McpServerSummary,
  McpUpdateResolution,
} from "../types/mcp";
import { WizardShell, type WizardStep } from "../components/wizard/WizardShell";
import { Callsign, Panel } from "../components/hud/Panel";
import { Loader } from "../components/hud/Loader";
import { Caution, ReviewFacts, WhatHappensNext } from "../components/mcp/McpBits";
import { OperationEnded, refusalOf, useMcpOperation } from "../components/mcp/mcpOperation";
import { Change, GoFacts, LinkRefusal, OriginFacts, ResolveProgress } from "../components/mcp/RepoLink";
import {
  installedIntegrity,
  linkDisplay,
  updatedFlashSaid,
  updateSteps,
  upToDateWords,
} from "../components/mcp/repoLinkModel";
import { errorText } from "../components/mcp/mcpData";
import { when } from "../components/mcp/mcpModel";
import { lagWords } from "../components/mcp/updateModel";
import styles from "../components/mcp/mcp.module.css";

type Phase = "loading" | "reading" | "refused" | "review" | "uptodate" | "conflict";

export default function McpUpdate() {
  const { serverId = "" } = useParams();
  return <UpdatePage key={serverId} serverId={serverId} />;
}

function UpdatePage({ serverId }: { serverId: string }) {
  const t = useT();
  const brand = useBrand();
  const navigate = useNavigate();
  const steps: WizardStep[] = [
    { id: "source", label: t("mcp.next.source") },
    { id: "review", label: t("mcp.next.review") },
    { id: "check", label: t("mcp.next.check") },
  ];
  const [detail, setDetail] = useState<McpServerDetail | null>(null);
  const [loadError, setLoadError] = useState<Said>("");
  const [phase, setPhase] = useState<Phase>("loading");
  const [progress, setProgress] = useState<McpResolveProgress>({});
  const [result, setResult] = useState<McpUpdateResolution | null>(null);
  const [refusal, setRefusal] = useState<{ error: Said; details: McpLinkFacts | null; code?: string } | null>(null);
  const [conflict, setConflict] = useState<Said>("");
  const [note, setNote] = useState<Said>("");
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  // Set once the update is applied: a failed install retries the install only, never the PATCH.
  const [applied, setApplied] = useState<McpServerSummary | null>(null);
  const resolveOp = useMcpOperation();
  const installOp = useMcpOperation();
  const readSeq = useRef(0);
  // The read still running, if any: leaving the page stops it (the server holds one read per server).
  const running = useRef("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (running.current) void api.stopMcpOperation(running.current).catch(() => undefined);
    };
  }, []);

  /** Read the server, then its link (an operation the page polls); a newer read or Stop drops an
   *  older one's answer. */
  const read = useCallback(async () => {
    const seq = ++readSeq.current;
    let d: McpServerDetail;
    try {
      // The server as it is NOW: its link, and the `updated_at` an apply is fenced to.
      d = await api.mcpServer(serverId);
    } catch (e) {
      if (mounted.current && seq === readSeq.current)
        setLoadError((e as { status?: number }).status === 404 ? keep("mcpWizard.update.missing") : errorText(e));
      return;
    }
    if (!mounted.current || seq !== readSeq.current) return;
    setResult(null);
    setRefusal(null);
    setConflict("");
    setError("");
    setApplied(null);
    setProgress({});
    setDetail(d);
    setLoadError("");
    if (!d.server.origin) return; // said below: only a repository-link server updates from source
    setPhase("reading");
    try {
      const res = await resolveOp(
        `update:${serverId}:${seq}`,
        (rid) => {
          running.current = rid;
          return api.resolveMcpServerLink(serverId, rid);
        },
        (op) => {
          if (seq === readSeq.current) setProgress(op.progress ?? {});
        },
      );
      running.current = "";
      if (!res || seq !== readSeq.current) return;
      setResult(res);
      setPhase(res.up_to_date ? "uptodate" : "review");
    } catch (e) {
      running.current = "";
      if (seq !== readSeq.current) return;
      setRefusal({
        error: errorText(e),
        details: e instanceof OperationEnded ? (e.op?.details ?? null) : null,
        code: refusalOf(e).code,
      });
      setPhase("refused");
    }
  }, [serverId, resolveOp]);

  useEffect(() => {
    // Every setState in `read` follows an await (the server's read): nothing cascades.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (MCP_ID_RE.test(serverId)) void read();
  }, [serverId, read]);

  const back = mcpServerPath(serverId);
  const s = detail?.server;
  const name = s ? s.label || s.name : "";

  const stop = () => {
    readSeq.current += 1;
    const rid = running.current;
    running.current = "";
    if (rid) void api.stopMcpOperation(rid).catch(() => undefined);
    navigate(`${back}?tab=settings`, { state: { flash: keep("mcpWizard.update.stopped") } });
  };

  /** Apply the reading (source and origin together, server-held), then install exactly the review
   *  it showed. A failed install keeps the applied source: Install again retries the install. */
  const install = async () => {
    if (!s || !result || result.up_to_date) return;
    setBusy(true);
    setError("");
    setNote("");
    try {
      let target = applied;
      if (!target) {
        try {
          target = await api.applyMcpUpdate(s.id, result.resolution_id, s.updated_at);
        } catch (e) {
          if (e instanceof ApiError && e.status === 409) {
            setConflict(errorText(e));
            setPhase("conflict");
            return;
          }
          if (e instanceof ApiError && e.status === 404) {
            setNote(keep("mcpWizard.update.readingExpired", { product: brand.name }));
            void read();
            return;
          }
          throw e;
        }
        setApplied(target);
      }
      const sid = target.id;
      const rv = result.review.review_id;
      const done = await installOp(`${sid}:${rv}`, (rid) => api.installMcpServer(sid, rv, rid));
      if (!done) return;
      navigate(`${back}?tab=projects`, { state: { flash: updatedFlashSaid(result.source) } });
    } catch (e) {
      setError(errorText(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (!MCP_ID_RE.test(serverId) || loadError)
    return (
      <div className={styles.page} data-testid="mcp-update-missing">
        <div className={styles.wrap}>
          <Link className={styles.back} to={MCP_ID_RE.test(serverId) ? back : MCP_PATH}>
            <ArrowLeft size={14} aria-hidden="true" />{" "}
            {MCP_ID_RE.test(serverId) ? t("mcpWizard.update.backServer") : t("mcp.back.servers")}
          </Link>
          <div className={styles.alert} role="alert">
            <h2>{t("mcpWizard.update.readFailed")}</h2>
            <p>{said(t, loadError) || t("mcpWizard.update.missing")}</p>
            {MCP_ID_RE.test(serverId) && (
              <button type="button" className={styles.ghost} onClick={() => void read()}>
                <RefreshCw size={14} aria-hidden="true" /> {t("mcp.list.retry")}
              </button>
            )}
          </div>
        </div>
      </div>
    );

  const kind = result?.source.kind ?? progress.kind ?? s?.source.kind ?? "";
  const go = kind === "go";
  const previous = result?.previous;
  const oldIntegrity = s && previous ? installedIntegrity(s.installed, previous.source) : "";
  const prevVersion = previous && previous.source.kind !== "remote" ? previous.source.version : "";
  const target = result && result.source.kind !== "remote" ? result.source.version : "";
  const lag = s && result ? lagWords(target, s.update, result.up_to_date) : null;
  const lagLine = lag && (
    <p className={styles.note} role="note" data-testid="mcp-update-lag">
      {lag}
    </p>
  );

  const body = (() => {
    if (!s) return <Loader kind="skeleton" label={t("mcp.server.loading")} rows={4} />;
    if (!s.origin)
      return (
        <Panel rail="short" faceClassName={styles.face}>
          <Callsign title={t("mcp.update.fromSource")} value={s.name} />
          <p className={styles.note} role="status" data-testid="mcp-update-no-origin">
            {t("mcpWizard.update.noOrigin", { name: s.name })}
          </p>
        </Panel>
      );
    if (phase === "loading" || phase === "reading")
      return (
        <Panel rail="short" faceClassName={styles.face}>
          <Callsign title={t("mcpWizard.update.whatChanges")} value={linkDisplay(s.origin.url)} />
          {note && (
            <p className={styles.note} role="status">
              {said(t, note)}
            </p>
          )}
          <ResolveProgress
            link={s.origin.url}
            progress={progress}
            onStop={stop}
            installedCommit={s.origin.commit}
            note={
              s.source.kind === "remote"
                ? t("mcpWizard.update.readingKeepsAll", { name: s.name, commit: s.origin.commit.slice(0, 7) })
                : t("mcpWizard.update.readingKeeps", {
                    name: s.name,
                    version: s.source.version,
                    commit: s.origin.commit.slice(0, 7),
                  })
            }
          />
        </Panel>
      );
    if (phase === "refused" && refusal)
      return (
        <Panel rail="short" faceClassName={styles.face}>
          <Callsign title={t("mcpWizard.update.whatChanges")} value={linkDisplay(s.origin.url)} />
          <LinkRefusal
            error={refusal.error}
            details={refusal.details}
            code={refusal.code}
            onRetry={() => void read()}
            title={t("mcpWizard.update.refusedTitle")}
            retryLabel={t("mcpWizard.update.readAgain")}
          />
          <p className={styles.note}>{t("mcpWizard.update.refusedNote", { name: s.name })}</p>
        </Panel>
      );
    if (phase === "conflict")
      return (
        <Panel rail="short" faceClassName={styles.face}>
          <Callsign title={t("mcpWizard.update.whatChanges")} value={s.name} />
          <div className={`${styles.alert} ${styles.alertWarn}`} role="alert" data-testid="mcp-update-conflict">
            <h2>
              <span className="hud-led att" aria-hidden="true" />
              {t("mcpWizard.update.conflictTitle")}
            </h2>
            <p>{t("mcpWizard.update.conflictBody", { name: s.name })}</p>
            {conflict && <p className={styles.note}>{t("mcpWizard.update.serverSaid", { said: said(t, conflict) })}</p>}
          </div>
        </Panel>
      );
    if (phase === "uptodate" && result?.up_to_date)
      return (
        <Panel rail="short" faceClassName={styles.face}>
          <Callsign title={t("mcpWizard.update.upToDateTitle")} value={s.name} />
          <p className={styles.verdict} role="status" data-testid="mcp-update-current">
            <span className="hud-led up" aria-hidden="true" />
            <b>{upToDateWords(result.source, result.origin)}</b>
          </p>
          {lagLine}
          <dl className={styles.kv}>
            <dt>{t("mcpWizard.rows.repositoryLabel")}</dt>
            <dd className={styles.mono}>{linkDisplay(result.origin.url)}</dd>
            <dt>{t("mcpWizard.repo.read")}</dt>
            <dd>
              <span>
                {rich(t("mcpWizard.update.readHead", protect({ commit: result.origin.commit.slice(0, 7) })), [
                  (x) => <span className={styles.mono}>{x}</span>,
                ])}
              </span>
            </dd>
            {s.source.kind !== "remote" && (
              <>
                <dt>{t("mcp.step.installed")}</dt>
                <dd>
                  <span>
                    {(() => {
                      const v = protect({
                        package: s.source.package,
                        version: s.source.version,
                        commit: s.origin.commit.slice(0, 7),
                      });
                      return rich(
                        go ? t("mcpWizard.update.installedBuilt", v) : t("mcpWizard.update.installedFrom", v),
                        [(x) => <span className={styles.mono}>{x}</span>],
                      );
                    })()}
                    {s.installed?.installed_at ? ` · ${when(s.installed.installed_at)}` : ""}
                  </span>
                </dd>
              </>
            )}
          </dl>
          <p className={styles.note}>
            {go ? t("mcpWizard.update.upToDateNoteGo") : t("mcpWizard.update.upToDateNote")}
          </p>
        </Panel>
      );
    if (result && !result.up_to_date) {
      const pkg = result.source.kind !== "remote" ? result.source : null;
      return (
        <Panel rail="short" faceClassName={styles.face} data-testid="mcp-update-review">
          <Callsign title={t("mcpWizard.update.whatChanges")} value={s.name} />
          {note && (
            <p className={styles.note} role="status">
              {said(t, note)}
            </p>
          )}
          {lagLine}
          <OriginFacts resolution={result} previous={previous} />
          {go ? (
            <GoFacts review={result.review} facts={result.facts} previous={{ version: prevVersion, integrity: oldIntegrity }} />
          ) : (
            <>
              <dl className={styles.kv} data-testid="mcp-update-package">
                <dt>{t("mcp.server.version")}</dt>
                <dd>
                  <Change old={prevVersion} now={pkg?.version ?? ""} />
                </dd>
                <dt>{t("mcp.facts.integrity")}</dt>
                <dd>
                  <Change
                    old={oldIntegrity}
                    now={result.review.integrity}
                    short={oldIntegrity && oldIntegrity !== result.review.integrity ? (h) => `${h.slice(0, 14)}…` : undefined}
                  />
                </dd>
              </dl>
              <ReviewFacts facts={result.review} />
            </>
          )}
          <Caution title={t("mcp.caution.code")}>{t("mcp.caution.codeBody")}</Caution>
          {applied && error ? (
            <div className={styles.alert} role="alert" data-testid="mcp-update-install-failed">
              <h2>{t("mcpWizard.update.notInstalledTitle")}</h2>
              <p>
                {(() => {
                  const v = { name: s.name, version: pkg?.version ?? "", error: said(t, error) };
                  return go ? t("mcpWizard.update.buildFailed", v) : t("mcpWizard.update.installFailed", v);
                })()}
              </p>
              <p className={styles.note}>{t("mcpWizard.update.notInstalledNote", { name: s.name })}</p>
            </div>
          ) : busy ? (
            <p className={styles.note} role="status" data-testid="mcp-op-note">
              {go ? t("mcpWizard.update.applyingGo") : t("mcpWizard.update.applyingPackage")}
            </p>
          ) : (
            <p className={styles.note}>
              {(() => {
                const v = { version: pkg?.version ?? "", previous: prevVersion || t("mcpWizard.update.currentVersion") };
                return go ? t("mcpWizard.update.pendingGo", v) : t("mcpWizard.update.pendingPackage", v);
              })()}
            </p>
          )}
        </Panel>
      );
    }
    return null;
  })();

  const upToDate = phase === "uptodate";
  const onNext =
    !s || !s.origin || phase === "refused"
      ? undefined
      : upToDate
        ? () => navigate(back)
        : phase === "conflict"
          ? () => void read()
          : () => void install();
  const nextLabel = upToDate
    ? t("mcpWizard.update.backTo", { name })
    : phase === "conflict"
      ? t("mcpWizard.update.again")
      : busy
        ? t("mcp.server.installing")
        : applied && error
          ? t("mcpWizard.update.installAgain")
          : t("mcp.server.install");

  return (
    <WizardShell
      kicker={s ? t("mcpWizard.update.kicker", { name: s.name }) : t("mcp.update.fromSource")}
      steps={steps}
      current={1}
      wide
      heading={upToDate ? t("mcpWizard.update.nothing") : t("mcpWizard.update.whatChanges")}
      onNext={onNext}
      nextLabel={nextLabel}
      nextDisabled={busy || (!upToDate && phase !== "conflict" && phase !== "review")}
      leaveGuard={false}
      leaveTitle={t("mcpWizard.update.leave")}
      secondary={
        upToDate ? undefined : (
          <Link className={styles.ghost} to={back}>
            {t("mcpWizard.cancel")}
          </Link>
        )
      }
    >
      <div className={styles.stepGrid} data-testid="mcp-update" data-phase={phase}>
        <div className={styles.valueCell}>
          {body}
          {error && !applied && (
            <p className={styles.error} role="alert" data-testid="mcp-wizard-error">
              {said(t, error)}
            </p>
          )}
        </div>
        <Panel rail="short" faceClassName={styles.face} className={styles.aside}>
          <Callsign title={t("mcpWizard.whatNext")} />
          <WhatHappensNext
            current={1}
            items={s?.origin ? updateSteps(s.name, s.origin.url, kind, upToDate) : undefined}
          />
        </Panel>
      </div>
    </WizardShell>
  );
}
