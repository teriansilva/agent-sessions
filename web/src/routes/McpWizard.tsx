/** Library → MCP servers → Add (#2163 P1c): the five-step setup on the app's one wizard shell —
 *  Source · Review · Settings · Check · Enable.
 *
 *  - **Source** registers the server (nothing is fetched). A **Repository link** (#2353) registers
 *    nothing yet: Review reads the link (a polled operation, stoppable), shows where the package
 *    comes from with "not built from this commit", then P1b's review of the published release;
 *    Install registers it bound to that resolution and installs exactly that lock. Every state
 *    before registration offers Cancel, never Finish later.
 *  - **Review** shows what will run. A remote server has nothing to install; a package is resolved
 *    into a lock (`/review`) and installed only when the operator presses Install (`/install`).
 *    Both are operations the page polls (`useMcpOperation`): a package can take minutes.
 *  - **Settings** stores each NEW credential in Variables (write-only, one request), then saves the
 *    rows naming it, and runs the shared check.
 *  - **Check** shows each step's LED and evidence; a failure offers Edit credentials / Run again.
 *  - **Enable** turns the server on per project. A project without its own credentials gets the
 *    shared ones bound (Variables' explicit reference); one whose set has no passing check is
 *    checked first and stays off if that fails. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Box, Check, GitBranch, Globe, KeyRound, Package, Power } from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MCP_PATH, mcpServerPath } from "../lib/routes";
import type {
  McpCheckRow,
  McpLinkFacts,
  McpResolution,
  McpResolveProgress,
  McpReviewFacts,
  McpServerDetail,
  McpServerSummary,
  McpSource,
} from "../types/mcp";
import { WizardShell, type WizardStep } from "../components/wizard/WizardShell";
import { Callsign, Panel } from "../components/hud/Panel";
import { Field, Seg } from "../components/hud/Controls";
import { Loader } from "../components/hud/Loader";
import {
  Caution,
  CheckReport,
  ProjectSquare,
  RemoteFacts,
  ReviewFacts,
  RunAgainLabel,
  StateWords,
  WhatHappensNext,
} from "../components/mcp/McpBits";
import { SettingsEditor } from "../components/mcp/SettingsEditor";
import { OperationEnded, refusalOf, useMcpOperation } from "../components/mcp/mcpOperation";
import { GoFacts, LinkRefusal, OriginFacts, ResolveProgress } from "../components/mcp/RepoLink";
import { linkDisplay, linkError, nameFromLink, normalizeLink } from "../components/mcp/repoLinkModel";
import { bindShared, errorText, storeNewCredentials, useProjects, useSecrets } from "../components/mcp/mcpData";
import {
  argsFromText,
  bindPlan,
  checkView,
  credentialWords,
  enableAction,
  finalProjects,
  hasSignIn,
  nameError,
  rowsFromSettings,
  settingsFromRows,
  sharedAvailable,
  signInRow,
  suggestName,
  validateRowsSaid,
  verdictWordsSaid,
  type EnableAction,
  type RowErrors,
  type SettingRow,
} from "../components/mcp/mcpModel";
import styles from "../components/mcp/mcp.module.css";

type Kind = "remote" | "npm" | "pypi" | "repo";

const STEP_IDS = ["source", "review", "settings", "check", "enable"] as const;

const sameSource = (a: McpSource | undefined, b: McpSource | undefined) => JSON.stringify(a) === JSON.stringify(b);

export default function McpWizard() {
  const t = useT();
  const brand = useBrand();
  const steps: WizardStep[] = [
    { id: "source", label: t("mcp.next.source") },
    { id: "review", label: t("mcp.next.review") },
    { id: "settings", label: t("mcp.next.settings") },
    { id: "check", label: t("mcp.next.check") },
    { id: "enable", label: t("mcp.next.enable") },
  ];
  const headings = [
    t("mcpWizard.heading.source"),
    t("mcpWizard.heading.review"),
    t("mcpWizard.heading.settings"),
    t("mcpWizard.heading.check"),
    t("mcpWizard.heading.enable"),
  ];
  const navigate = useNavigate();
  const { projects, name: projectName, color } = useProjects();
  const secretsState = useSecrets();
  const [step, setStep] = useState(0);
  const [server, setServer] = useState<McpServerSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");

  // ---- step 1: source
  const [kind, setKind] = useState<Kind>("remote");
  const [url, setUrl] = useState("");
  const [link, setLink] = useState("");
  const [pkg, setPkg] = useState("");
  const [version, setVersion] = useState("");
  const [entrypoint, setEntrypoint] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [label, setLabel] = useState("");
  const [tried, setTried] = useState(false);

  const source: McpSource = useMemo(
    () =>
      kind === "remote"
        ? { kind, url: url.trim() }
        : {
            kind: kind === "repo" ? "npm" : kind,
            package: pkg.trim(),
            version: version.trim(),
            ...(kind === "pypi" && entrypoint.trim() ? { entrypoint: entrypoint.trim() } : {}),
          },
    [kind, url, pkg, version, entrypoint],
  );
  // The name follows the source until the operator types one of their own.
  const name = nameTouched ? nameInput : kind === "repo" ? nameFromLink(link) : suggestName(source);
  const isPkgKind = kind === "npm" || kind === "pypi";

  const sourceErrors = {
    url: kind === "remote" && !/^https:\/\/\S+$/.test(url.trim()) ? t("mcpWizard.source.urlError") : "",
    link: kind === "repo" ? linkError(link) : "",
    pkg: isPkgKind && !pkg.trim() ? t("mcpWizard.source.pkgError") : "",
    version:
      isPkgKind && !/^\d+(\.\d+)*([-.+][0-9A-Za-z.-]+)?$/.test(version.trim())
        ? t("mcpWizard.source.versionError")
        : "",
    name: nameError(name, brand.name),
  };
  const sourceValid = !Object.values(sourceErrors).some(Boolean);

  const saveSource = async () => {
    setTried(true);
    if (!sourceValid) return;
    if (kind === "repo") return void readLink();
    setBusy(true);
    setError("");
    try {
      let next: McpServerSummary;
      if (!server) {
        next = await api.createMcpServer({ name, label: label.trim(), source });
      } else if ((server.source.kind === "remote") !== (kind === "remote")) {
        // A server keeps its kind; this one was only just registered here, so start it again.
        await api.deleteMcpServer(server.id, server.updated_at);
        next = await api.createMcpServer({ name, label: label.trim(), source });
      } else if (server.name !== name || server.label !== label.trim() || !sameSource(server.source, source)) {
        next = await api.updateMcpServer(server.id, { name, label: label.trim(), source }, server.updated_at);
      } else next = server;
      const changed = !sameSource(next.source, server?.source);
      if (changed) setFacts(null);
      setServer(next);
      setStep(1);
      const nextInstalled =
        !!next.installed && sameSource((next.installed as { source?: McpSource }).source, next.source);
      if (next.transport === "stdio" && !nextInstalled && (changed || (!facts && !reviewError)))
        void runReview(next);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // ---- step 2: review
  const [facts, setFacts] = useState<McpReviewFacts | null>(null);
  const [reviewError, setReviewError] = useState<Said>("");
  // A repository link (#2353): read on Review, before anything is registered.
  const [resolution, setResolution] = useState<McpResolution | null>(null);
  const [refusal, setRefusal] = useState<{ error: Said; details: McpLinkFacts | null; code?: string } | null>(null);
  const [progress, setProgress] = useState<McpResolveProgress>({});
  const [linkNote, setLinkNote] = useState<Said>("");
  const resolveOp = useMcpOperation();
  const readSeq = useRef(0);
  const readId = useRef("");
  const linkRead = kind === "repo" && !server; // the link's own Review: nothing registered yet
  const isPackage = server?.transport === "stdio" || linkRead;
  /** Read the link (an operation the page polls); a newer read or Stop drops an older one's answer. */
  const runResolve = async (target: string) => {
    const seq = ++readSeq.current;
    setResolution(null);
    setRefusal(null);
    setProgress({});
    try {
      const res = await resolveOp(
        `link:${normalizeLink(target)}:${seq}`,
        (rid) => {
          readId.current = rid;
          return api.resolveMcpLink(target, rid);
        },
        (op) => {
          if (seq === readSeq.current) setProgress(op.progress ?? {});
        },
      );
      if (res && seq === readSeq.current) setResolution(res);
    } catch (e) {
      if (seq !== readSeq.current) return;
      setRefusal({
        error: errorText(e),
        details: e instanceof OperationEnded ? (e.op?.details ?? null) : null,
        code: refusalOf(e).code,
      });
    }
  };
  const readLink = async () => {
    setError("");
    setLinkNote("");
    const target = link.trim();
    if (server) {
      if (server.origin && normalizeLink(server.origin.url) === normalizeLink(target)) {
        setStep(1);
        return;
      }
      // Registered only just now, here, from another source: start again from this link.
      setBusy(true);
      try {
        await api.deleteMcpServer(server.id, server.updated_at);
        setServer(null);
        setFacts(null);
      } catch (e) {
        setError(errorText(e));
        return;
      } finally {
        setBusy(false);
      }
    } else if (resolution && normalizeLink(resolution.origin.url) === normalizeLink(target)) {
      setStep(1);
      return;
    }
    setStep(1);
    void runResolve(target);
  };
  const stopReading = () => {
    readSeq.current += 1;
    const rid = readId.current;
    if (rid) void api.stopMcpOperation(rid).catch(() => undefined);
    setProgress({});
    setStep(0);
  };
  /** Install for a link: register it bound to the resolution (its source and origin, server-side),
   *  then install exactly the lock Review showed. An expired resolution is read again. */
  const registerFromLink = async (): Promise<McpServerSummary | null> => {
    if (!resolution) return null;
    try {
      return await api.createMcpServer({
        name,
        label: label.trim(),
        source: resolution.source,
        resolution_id: resolution.resolution_id,
      });
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 409)) {
        setLinkNote(keep("mcpWizard.review.readingExpired"));
        void runResolve(link.trim());
        return null;
      }
      throw e;
    }
  };
  const installed = !!server?.installed && sameSource((server.installed as { source?: McpSource }).source, server.source);
  // Both run on the server as polled operations (#2163 P1b): a package can take minutes.
  const reviewOp = useMcpOperation();
  const installOp = useMcpOperation();
  const runReview = async (target: McpServerSummary | null = server) => {
    if (!target) return;
    setReviewError("");
    setFacts(null);
    try {
      const reviewed = await reviewOp(`${target.id}@${target.updated_at}`, (rid) => api.reviewMcpServer(target.id, rid));
      if (reviewed) setFacts(reviewed);
    } catch (e) {
      setReviewError(errorText(e));
    }
  };
  const install = async () => {
    setBusy(true);
    setError("");
    try {
      let target = server;
      let reviewed = facts;
      if (!target && linkRead) {
        target = await registerFromLink();
        if (!target) return;
        reviewed = resolution?.review ?? null;
        setServer(target);
        setFacts(reviewed);
      }
      if (!target || !reviewed) return;
      const sid = target.id;
      const rv = reviewed.review_id;
      const next = await installOp(`${sid}:${rv}`, (rid) => api.installMcpServer(sid, rv, rid));
      if (!next) return;
      setServer(next);
      setStep(2);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // ---- step 3: settings
  const [rows, setRows] = useState<SettingRow[]>([]);
  const [argsText, setArgsText] = useState("");
  const [rowErrors, setRowErrors] = useState<Record<string, RowErrors>>({});
  const [dirty, setDirty] = useState(false);
  const editRows = (next: SettingRow[]) => {
    setRows(next);
    setDirty(true);
  };
  // #2472: a remote server that answers "sign in first" gets a Sign in row to start with. One
  // unauthenticated request to the address the operator typed; a failed ask changes nothing.
  const [signInOffered, setSignInOffered] = useState(false);
  // The hand-over waits for `dirty` to clear: leaving with it set would raise the leave guard.
  const [handOver, setHandOver] = useState("");
  useEffect(() => {
    if (!handOver || dirty) return;
    navigate(`${mcpServerPath(handOver)}?tab=projects`, {
      state: { flash: keep("mcpWizard.settings.handOver") },
    });
  }, [handOver, dirty, navigate]);
  const offerSignIn = async (target: McpServerSummary) => {
    if (target.source.kind !== "remote") return;
    try {
      const { asks_for_sign_in } = await api.probeMcpSignIn(target.source.url);
      if (!asks_for_sign_in) return;
      setRows((current) => (current.length === 0 ? [signInRow(target.name)] : current));
      setSignInOffered(true);
      setDirty(true);
    } catch {
      // The operator can still choose Sign in by hand.
    }
  };
  const saveSettings = async () => {
    if (!server) return;
    const errs = validateRowsSaid(rows, server.transport, secretsState.names);
    setRowErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setError("");
    try {
      const stored = await storeNewCredentials(rows);
      setRows(stored.rows);
      secretsState.remember(stored.created); // a retry after a later failure sees them
      if (stored.failed) {
        setRowErrors({ [stored.failed.rid]: { variable: stored.failed.message } });
        return;
      }
      await secretsState.reload();
      const next = await api.updateMcpServer(
        server.id,
        {
          settings: settingsFromRows(stored.rows, server.transport),
          ...(server.transport === "stdio" ? { args: argsFromText(argsText) } : {}),
        },
        server.updated_at,
      );
      setServer(next);
      setDirty(false);
      if (hasSignIn(next.settings)) {
        // #2472: a signed-in server is checked after its sign-in, which happens on the provider's
        // page and comes back to the server's own page. The wizard hands over there.
        setHandOver(next.id);
        return;
      }
      setStep(3);
      void runCheck(next.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // ---- step 4: check
  const [check, setCheck] = useState<McpCheckRow | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<Said>("");
  const runCheck = async (id = server?.id) => {
    if (!id) return;
    setChecking(true);
    setCheckError("");
    try {
      setCheck(await api.checkMcpServer(id, "shared"));
    } catch (e) {
      setCheckError(errorText(e));
    } finally {
      setChecking(false);
    }
  };

  // ---- step 5: enable
  const [detail, setDetail] = useState<McpServerDetail | null>(null);
  const [detailError, setDetailError] = useState<Said>("");
  const [mode, setMode] = useState<"all" | "selected">("selected");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [report, setReport] = useState<Record<string, Said>>({});
  const [enableDone, setEnableDone] = useState(false);
  const loadDetail = useCallback(async () => {
    if (!server) return null;
    try {
      const d = await api.mcpServer(server.id);
      setDetail(d);
      setDetailError("");
      return d;
    } catch (e) {
      setDetailError(errorText(e));
      return null;
    }
  }, [server]);
  /** Arriving at Enable: read the per-project state, and pre-tick every project that can be on.
   *  From then on the ticks are the operator's. */
  const arriveAtEnable = async () => {
    setStep(4);
    setDetail(null);
    const d = await loadDetail();
    if (!d) return;
    const shared = sharedAvailable(d);
    setChosen(new Set(d.status.projects.filter((r) => enableAction(r, shared) !== "blocked").map((r) => r.project_id)));
  };
  const actions = useMemo(() => {
    const out = new Map<string, EnableAction>();
    if (!detail) return out;
    const shared = sharedAvailable(detail);
    for (const r of detail.status.projects) out.set(r.project_id, enableAction(r, shared));
    return out;
  }, [detail]);
  const targets = useMemo(
    () =>
      detail
        ? detail.status.projects
            .map((r) => r.project_id)
            .filter((p) => actions.get(p) !== "blocked" && (mode === "all" || chosen.has(p)))
        : [],
    [detail, actions, mode, chosen],
  );

  const enable = async () => {
    if (!server || !detail) return;
    setBusy(true);
    setError("");
    const words: Record<string, Said> = {};
    setReport({});
    try {
      const bindRows = detail.status.projects.filter((r) => actions.get(r.project_id) === "bind");
      await bindShared(bindPlan(bindRows, new Set(targets)));
      let d = (await loadDetail()) ?? detail;
      const passed = new Set<string>();
      for (const pid of targets) {
        const row = d.status.projects.find((r) => r.project_id === pid);
        if (!row) continue;
        if (row.check === "passed") {
          passed.add(pid);
          continue;
        }
        if (row.credentials === "missing") {
          words[pid] = keep("mcpWizard.enable.noCredentials");
          continue;
        }
        words[pid] = keep("mcp.report.checking");
        setReport({ ...words });
        try {
          const c = await api.checkMcpServer(server.id, pid);
          if (c.outcome === "passed") {
            passed.add(pid);
            delete words[pid];
          } else {
            const bad = c.steps.find((s) => !s.ok && s.step !== "stderr");
            words[pid] = bad
              ? keep("mcpWizard.enable.leftOffDetail", { verdict: verdictWordsSaid(c), detail: bad.detail })
              : keep("mcpWizard.enable.leftOff", { verdict: verdictWordsSaid(c) });
          }
        } catch (e) {
          words[pid] = keep("mcpWizard.enable.errorLeftOff", { error: errorText(e) });
        }
        setReport({ ...words });
      }
      d = (await loadDetail()) ?? d;
      const projectsValue = mode === "all" ? "all" : finalProjects(targets, passed);
      const next = await api.setMcpProjects(server.id, projectsValue, d.server.updated_at);
      setServer(next);
      await loadDetail();
      setReport(words);
      setEnableDone(true);
      if (Object.keys(words).length === 0) {
        navigate(mcpServerPath(server.id), {
          state: {
            flash:
              projectsValue === "all"
                ? keep("mcpWizard.enable.doneAll")
                : keep("mcpWizard.enable.doneSome", { count: projectsValue.length, n: String(projectsValue.length) }),
          },
        });
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // ---- navigation
  const goNext = () => {
    if (step === 0) void saveSource();
    else if (step === 1) {
      if (isPackage && !installed) void install();
      else {
        if (server && rows.length === 0 && server.settings.length) setRows(rowsFromSettings(server.settings));
        else if (server && rows.length === 0 && server.source.kind === "remote") void offerSignIn(server);
        setStep(2);
      }
    } else if (step === 2) void saveSettings();
    else if (step === 3) void arriveAtEnable();
    else void enable();
  };
  const nextLabel = [
    busy ? t("mcp.server.saving") : t("mcpWizard.next.review"),
    isPackage && !installed ? (busy ? t("mcp.server.installing") : t("mcp.server.install")) : t("mcpWizard.next.settings"),
    busy
      ? t("mcp.server.saving")
      : rows.some((x) => x.kind === "sign_in")
        ? t("mcpWizard.next.saveSignIn")
        : t("mcpWizard.next.saveCheck"),
    t("mcpWizard.next.enable"),
    busy ? t("mcpWizard.next.enabling") : t("mcp.next.enable"),
  ][step];
  const nextDisabled =
    busy ||
    (step === 1 && linkRead && !resolution) ||
    (step === 1 && !linkRead && isPackage && !installed && !facts) ||
    (step === 3 && (checking || !check)) ||
    (step === 4 && (!detail || (mode === "selected" && targets.length === 0)));
  // The shell draws `nextNote` in danger ink (it says why Next may not do what you hope), so it is
  // only the failed check's warning; the plain facts live in the panels.
  const nextNote =
    step === 3 && check && check.outcome !== "passed"
      ? t("mcpWizard.check.notPassed")
      : undefined;

  const leaveGuard =
    (step === 0 && !server && !!(url || pkg || version || link)) || (step === 2 && dirty);
  // A refused link offers no Install at all: Cancel, Back and Try another link only.
  const refusedLink = step === 1 && linkRead && !!refusal;
  const pickedTag = (
    <span className={styles.selected} data-testid="mcp-kind-selected">
      <Check size={12} aria-hidden="true" />
      {t("mcpWizard.source.selected")}
    </span>
  );

  const scopeLabel = t("mcpWizard.check.scope");
  const body = (() => {
    switch (step) {
      case 0:
        return (
          <Panel rail="short" faceClassName={styles.face}>
            <Callsign
              title={t("mcp.next.source")}
              value={
                {
                  remote: t("mcpWizard.source.kindRemote"),
                  npm: t("mcpWizard.source.kindNpm"),
                  pypi: t("mcpWizard.source.kindPypi"),
                  repo: t("mcpWizard.source.kindRepo"),
                }[kind]
              }
            />
            <fieldset className={styles.choices} data-testid="mcp-source-kinds">
              <legend className="nj-sr-only">{t("mcpWizard.source.kindLegend")}</legend>
              {(
                [
                  ["remote", Globe, t("mcpWizard.source.remoteTitle"), t("mcpWizard.source.remoteText")],
                  ["npm", Box, t("mcpWizard.source.npmTitle"), t("mcpWizard.source.npmText", { product: brand.name })],
                  ["pypi", Package, t("mcpWizard.source.pypiTitle"), t("mcpWizard.source.pypiText")],
                  ["repo", GitBranch, t("mcpWizard.source.repoTitle"), t("mcpWizard.source.repoText")],
                ] as const
              ).map(([value, Icon, title, text]) => (
                <label key={value} className={styles.choice}>
                  <input
                    type="radio"
                    name="mcp-kind"
                    value={value}
                    checked={kind === value}
                    disabled={busy}
                    onChange={() => setKind(value)}
                  />
                  <span className={styles.choiceHead}>
                    <Icon size={16} aria-hidden="true" />
                    {title}
                  </span>
                  <p>{text}</p>
                  {kind === value && pickedTag}
                </label>
              ))}
            </fieldset>
            <div className={styles.fields}>
              {kind === "repo" ? (
                <Field
                  className={styles.full}
                  label={t("mcpWizard.source.repoTitle")}
                  mono
                  type="url"
                  inputMode="url"
                  placeholder={t("mcpWizard.source.repoPlaceholder")}
                  value={link}
                  onChange={(e) => setLink(e.target.value)}
                  hint={rich(t("mcpWizard.source.repoHint", { product: brand.name }), [
                    (x) => <code>{x}</code>,
                    (x) => <code>{x}</code>,
                    (x) => <em>{x}</em>,
                  ])}
                  error={tried && sourceErrors.link ? sourceErrors.link : undefined}
                />
              ) : kind === "remote" ? (
                <Field
                  className={styles.full}
                  label={t("mcp.server.serverUrl")}
                  mono
                  type="url"
                  inputMode="url"
                  placeholder={t("mcpWizard.source.urlPlaceholder")}
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  hint={t("mcpWizard.source.urlHint")}
                  error={tried && sourceErrors.url ? sourceErrors.url : undefined}
                />
              ) : (
                <>
                  <Field
                    label={t("mcp.facts.package")}
                    mono
                    value={pkg}
                    onChange={(e) => setPkg(e.target.value)}
                    hint={kind === "npm" ? t("mcpWizard.source.pkgHintNpm") : t("mcpWizard.source.pkgHintPypi")}
                    error={tried && sourceErrors.pkg ? sourceErrors.pkg : undefined}
                  />
                  <Field
                    label={t("mcp.server.version")}
                    mono
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    hint={t("mcpWizard.source.versionHint")}
                    error={tried && sourceErrors.version ? sourceErrors.version : undefined}
                  />
                  {kind === "pypi" && (
                    <Field
                      className={styles.full}
                      label={t("mcpWizard.source.entrypoint")}
                      mono
                      value={entrypoint}
                      onChange={(e) => setEntrypoint(e.target.value)}
                      hint={t("mcpWizard.source.entrypointHint")}
                    />
                  )}
                </>
              )}
              <Field
                label={t("mcpWizard.dup.name")}
                mono
                value={name}
                onChange={(e) => {
                  setNameInput(e.target.value);
                  setNameTouched(true);
                }}
                hint={rich(
                  t("mcpWizard.source.nameHint", protect({ name: name || t("mcpWizard.source.nameFallback") })),
                  [(x) => <code>{x}</code>],
                )}
                error={tried && sourceErrors.name ? sourceErrors.name : undefined}
              />
              <Field
                label={t("mcpWizard.dup.label")}
                value={label}
                maxLength={80}
                onChange={(e) => setLabel(e.target.value)}
                hint={t("mcpWizard.source.labelHint")}
              />
            </div>
          </Panel>
        );
      case 1:
        return (
          <Panel rail="short" faceClassName={styles.face}>
            <Callsign
              title={t("mcpWizard.heading.review")}
              value={server?.name ?? (linkRead ? (resolution ? name : linkDisplay(link)) : undefined)}
            />
            {linkRead ? (
              refusal ? (
                <LinkRefusal error={refusal.error} details={refusal.details} code={refusal.code} onRetry={() => setStep(0)} />
              ) : !resolution ? (
                <ResolveProgress link={link} progress={progress} onStop={stopReading} />
              ) : (
                <>
                  {linkNote && (
                    <p className={styles.note} role="status">
                      {said(t, linkNote)}
                    </p>
                  )}
                  <OriginFacts resolution={resolution} />
                  {resolution.source.kind === "go" ? (
                    <GoFacts review={resolution.review} facts={resolution.facts} />
                  ) : (
                    <ReviewFacts facts={resolution.review} />
                  )}
                  <Caution title={t("mcp.caution.code")}>{t("mcp.caution.codeBody")}</Caution>
                  {resolution.source.kind === "go" ? (
                    busy ? (
                      <p className={styles.note} role="status" data-testid="mcp-op-note">
                        {t("mcpWizard.review.registeringGo")}
                      </p>
                    ) : (
                      <p className={styles.note}>{t("mcpWizard.review.notBuilt")}</p>
                    )
                  ) : busy ? (
                    <p className={styles.note} role="status" data-testid="mcp-op-note">
                      {t("mcpWizard.review.registeringPackage")}
                    </p>
                  ) : (
                    <p className={styles.note}>{t("mcpWizard.review.noPackageYet")}</p>
                  )}
                </>
              )
            ) : !server ? null : !isPackage ? (
              <>
                <RemoteFacts url={(server.source as { url: string }).url} />
                <Caution title={t("mcpWizard.review.serverCaution")}>{t("mcpWizard.review.serverCautionBody")}</Caution>
              </>
            ) : installed ? (
              <p className={styles.note} role="status">
                <StateWords tone="up" words={t("mcp.step.installed")} /> {t("mcpWizard.review.installed")}
              </p>
            ) : reviewError ? (
              <div className={styles.alert} role="alert">
                <h2>{t("mcpWizard.review.failed")}</h2>
                <p>{said(t, reviewError)}</p>
                <button type="button" className={styles.ghost} onClick={() => void runReview()}>
                  <RunAgainLabel busy={false} label={t("mcpWizard.review.again")} />
                </button>
              </div>
            ) : !facts ? (
              <>
                <Loader kind="steps" label={t("mcpWizard.review.resolving")} />
                <p className={styles.note} data-testid="mcp-op-note">
                  {t("mcpWizard.review.busyHost")}
                </p>
              </>
            ) : (
              <>
                {server.origin && resolution && <OriginFacts resolution={resolution} />}
                {facts.source.kind === "go" ? (
                  <GoFacts review={facts} facts={resolution?.facts} />
                ) : (
                  <ReviewFacts facts={facts} />
                )}
                <Caution title={t("mcp.caution.code")}>{t("mcp.caution.codeBody")}</Caution>
                {busy ? (
                  <p className={styles.note} role="status" data-testid="mcp-op-note">
                    {t("mcpWizard.review.installing")}
                  </p>
                ) : (
                  <p className={styles.note}>{t("mcpWizard.review.nothingYet")}</p>
                )}
              </>
            )}
          </Panel>
        );
      case 2:
        return (
          <Panel rail="short" faceClassName={styles.face}>
            <Callsign title={t("mcp.server.settingsTitle")} value={t("mcp.server.settingsShared")} />
            {secretsState.error && (
              <p className={styles.error}>{t("mcpWizard.variablesUnreadable", { error: said(t, secretsState.error) })}</p>
            )}
            {signInOffered && rows.some((x) => x.kind === "sign_in") && (
              <p className={styles.status} role="status" data-testid="mcp-sign-in-offered">
                {rich(t("mcpWizard.settings.signInOffered", protect({ name: server?.name ?? "" })), [
                  (x) => <strong>{x}</strong>,
                ])}
              </p>
            )}
            {server && (
              <SettingsEditor
                rows={rows}
                onChange={editRows}
                transport={server.transport}
                serverName={server.name}
                secrets={secretsState.secrets}
                errors={rowErrors}
                disabled={busy}
              />
            )}
            {server?.transport === "stdio" && (
              <Field
                as="textarea"
                label={t("mcpWizard.settings.arguments")}
                mono
                rows={2}
                value={argsText}
                onChange={(e) => {
                  setArgsText(e.target.value);
                  setDirty(true);
                }}
                hint={t("mcp.server.argumentsHint")}
              />
            )}
            <p className={styles.note}>{rich(t("mcpWizard.settings.sharedNote"), [(x) => <b>{x}</b>])}</p>
          </Panel>
        );
      case 3:
        return (
          <Panel rail="short">
            <div className={styles.face}>
              <Callsign title={t("mcp.next.check")} value={scopeLabel} />
            </div>
            {checkError ? (
              <div className={styles.face}>
                <p className={styles.error} role="alert">
                  {said(t, checkError)}
                </p>
                <div className={styles.btnRow}>
                  <button type="button" className={styles.ghost} onClick={() => void runCheck()} disabled={checking}>
                    <RunAgainLabel busy={checking} />
                  </button>
                </div>
              </div>
            ) : checking && !check ? (
              <div className={styles.face}>
                <Loader kind="steps" label={t("mcpWizard.check.starting")} />
              </div>
            ) : check ? (
              <CheckReport
                row={check}
                actions={
                  <>
                    {check.outcome !== "passed" && (
                      <button type="button" className={styles.primary} onClick={() => setStep(2)}>
                        <KeyRound size={14} aria-hidden="true" />
                        {t("mcpWizard.check.editCredentials")}
                      </button>
                    )}
                    <button type="button" className={styles.ghost} onClick={() => void runCheck()} disabled={checking}>
                      <RunAgainLabel busy={checking} />
                    </button>
                  </>
                }
              />
            ) : (
              <div className={styles.face}>
                <button type="button" className={styles.primary} onClick={() => void runCheck()}>
                  {t("mcp.server.runCheck")}
                </button>
              </div>
            )}
            <div className={styles.face}>
              <p className={styles.note}>{t("mcpWizard.check.probeNote", { product: brand.name })}</p>
            </div>
          </Panel>
        );
      default:
        return (
          <Panel rail="short" faceClassName={styles.face}>
            <Callsign
              title={t("mcpWizard.enable.for")}
              value={
                detail
                  ? mode === "all"
                    ? t("mcpWizard.enable.allValue")
                    : t("mcpWizard.enable.someValue", {
                        n: String(targets.length),
                        total: String(detail.status.projects.length),
                      })
                  : undefined
              }
            />
            <Seg<"all" | "selected">
              label={t("mcpWizard.enable.for")}
              value={mode}
              onChange={setMode}
              testId="mcp-enable-mode"
              options={[
                { value: "all", label: t("mcp.projects.all") },
                { value: "selected", label: t("mcpWizard.source.selected") },
              ]}
            />
            <p className={styles.note}>
              {mode === "all" ? t("mcpWizard.enable.allNote") : t("mcpWizard.enable.selectedNote")}
            </p>
            {detailError && (
              <p className={styles.error} role="alert">
                {said(t, detailError)}
              </p>
            )}
            {!detail ? (
              !detailError && <Loader kind="skeleton" label={t("mcpWizard.enable.loading")} rows={3} />
            ) : detail.status.projects.length === 0 ? (
              <p className={styles.note}>{t("mcpWizard.enable.noProjects")}</p>
            ) : (
              <ul className={styles.ptbl} aria-label={t("mcp.server.projects")}>
                <li className={`${styles.phead} ${styles.enableRow}`} aria-hidden="true">
                  <span>{t("mcp.server.colProject")}</span>
                  <span>{t("mcp.server.colCredentials")}</span>
                  <span>{t("mcp.next.check")}</span>
                  <span>{t("mcp.next.enable")}</span>
                </li>
                {detail.status.projects.map((r) => {
                  const act = actions.get(r.project_id) ?? "blocked";
                  const cv = checkView(r.check, r.checked_at);
                  const pname = projectName(r.project_id);
                  const on = act !== "blocked" && (mode === "all" || chosen.has(r.project_id));
                  return (
                    <li
                      key={r.project_id}
                      className={`${styles.prow} ${styles.enableRow}`}
                      data-testid="mcp-enable-row"
                      data-project={r.project_id}
                      data-action={act}
                    >
                      <span className={styles.pname}>
                        <ProjectSquare color={color(r.project_id)} />
                        {pname}
                        {act === "blocked" && <small>{t("mcpWizard.enable.ownOnly")}</small>}
                      </span>
                      <span className={styles.cell}>
                        <span className={styles.cellLabel}>{t("mcp.server.colCredentials")}</span>
                        {act === "bind" ? (
                          <span className={styles.cred}>
                            {rich(t("mcpWizard.enable.sharedBound"), [(x) => <small>{x}</small>])}
                          </span>
                        ) : act === "blocked" ? (
                          <StateWords tone="att" words={t("mcp.credentials.missing")} />
                        ) : (
                          <span className={styles.cred}>{credentialWords(r.credentials)}</span>
                        )}
                      </span>
                      <span className={styles.cell}>
                        <span className={styles.cellLabel}>{t("mcp.next.check")}</span>
                        {report[r.project_id] ? (
                          <span className={styles.note} role="status">
                            {said(t, report[r.project_id])}
                          </span>
                        ) : act === "blocked" ? (
                          <span className={styles.note}>—</span>
                        ) : r.check === "passed" || (act === "bind" && check?.outcome === "passed") ? (
                          <StateWords tone="up" words={r.check === "passed" ? cv.words : t("mcpWizard.enable.passedShared")} />
                        ) : (
                          <>
                            <StateWords tone="idle" words={t("mcp.check.notRun")} />
                            <span className={styles.note}>{t("mcpWizard.enable.runsOnEnable")}</span>
                          </>
                        )}
                      </span>
                      <span className={styles.cell}>
                        {act === "blocked" ? (
                          <Link className={styles.linkBtn} to={`${mcpServerPath(server?.id ?? "")}?tab=projects`}>
                            {t("mcpWizard.enable.addFirst")}
                          </Link>
                        ) : (
                          <label className={styles.pick}>
                            <input
                              type="checkbox"
                              checked={on}
                              disabled={busy || mode === "all"}
                              aria-label={t("mcpWizard.enable.forProject", { project: pname })}
                              onChange={(e) =>
                                setChosen((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(r.project_id);
                                  else next.delete(r.project_id);
                                  return next;
                                })
                              }
                            />
                            <span>{on ? t("mcpWizard.enable.on") : t("mcpWizard.enable.off")}</span>
                          </label>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            <p className={styles.note}>{t("mcpWizard.enable.note")}</p>
            {enableDone && server && (
              <div className={styles.btnRow}>
                <Link className={styles.ghost} to={mcpServerPath(server.id)}>
                  <Power size={14} aria-hidden="true" />
                  {t("mcpWizard.enable.openServer")}
                </Link>
              </div>
            )}
          </Panel>
        );
    }
  })();

  return (
    <WizardShell
      kicker={t("mcp.list.add")}
      steps={steps}
      current={step}
      wide
      canJump={(i) => i < step && !busy}
      onJump={setStep}
      heading={headings[step]}
      onBack={step > 0 ? () => setStep(step - 1) : undefined}
      onNext={refusedLink ? undefined : goNext}
      nextLabel={nextLabel}
      nextDisabled={nextDisabled}
      nextNote={nextNote}
      leaveGuard={leaveGuard}
      leaveTitle={t("mcpWizard.leave")}
      secondary={
        server ? (
          <Link className={styles.ghost} to={mcpServerPath(server.id)}>
            {t("mcpWizard.finishLater")}
          </Link>
        ) : (
          <Link className={styles.ghost} to={MCP_PATH}>
            {t("mcpWizard.cancel")}
          </Link>
        )
      }
    >
      <div className={styles.stepGrid} data-testid={`mcp-step-${STEP_IDS[step]}`}>
        <div className={styles.valueCell}>
          {body}
          {error && (
            <p className={styles.error} role="alert" data-testid="mcp-wizard-error">
              {said(t, error)}
            </p>
          )}
        </div>
        <Panel rail="short" faceClassName={styles.face} className={styles.aside}>
          <Callsign title={t("mcpWizard.whatNext")} />
          {/* Not "nothing is downloaded": reading a Go link fetches the module's metadata (and, the first
              time, the Go toolchain). What waits for Install is the server itself (#2427). */}
          <WhatHappensNext current={step} sourceNote={kind === "repo" ? t("mcpWizard.sourceNote") : undefined} />
          {projects && projects.length === 0 && step === 4 && (
            <p className={styles.note}>{t("mcpWizard.noProjects")}</p>
          )}
        </Panel>
      </div>
    </WizardShell>
  );
}
