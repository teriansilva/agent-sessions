/** Library → MCP servers → one server (#2163 P1c): Overview (its tools, from the newest passing
 *  check) · Projects (credentials Own / Shared / Missing, the check, the switch, per project) ·
 *  Settings (the shared values, arguments, the probe, a new version) · Activity (check history).
 *  The ⋯ menu disables, enables, duplicates (#2430: a second login under its own name) and removes
 *  it.
 *
 *  A changed credential or setting makes a project's check stale: it shows "Credentials changed —
 *  check again" (amber), its switch stays on, and the broker delivers nothing until a check passes.
 *  Running sessions keep what they started with until they exit; the page says so.
 *
 *  "Newer version available" (#2431): Overview and Settings → Source say what the registry last
 *  said about the installed version (cache only) with the update action that fits the server, and
 *  Check for updates, which answers at once: the page re-reads the server while the read runs in
 *  the background (every 1.5 s, for at most 30 s) and never blocks on the registry. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft, Copy, GitBranch, KeyRound, LogIn, LogOut, MoreHorizontal, Plug, Power, RefreshCw, Trash2, Upload, Package } from "lucide-react";

import { useBrand } from "../app/brand";
import { api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MCP_ID_RE, MCP_PATH, mcpServerPath, mcpServerUpdatePath } from "../lib/routes";
import type { McpProjectStatus, McpReviewFacts, McpServerDetail, McpSource } from "../types/mcp";
import { Callsign, Panel } from "../components/hud/Panel";
import { Disclosure, Field, Switch, Tabs } from "../components/hud/Controls";
import { Loader } from "../components/hud/Loader";
import { RowMenu, type RowMenuEntry } from "../components/sidebar/RowMenu";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { Caution, CheckReport, ProjectSquare, ReviewFacts, RunAgainLabel, StateWords } from "../components/mcp/McpBits";
import { DuplicateDialog } from "../components/mcp/DuplicateDialog";
import { SettingsEditor } from "../components/mcp/SettingsEditor";
import { useMcpOperation } from "../components/mcp/mcpOperation";
import { OriginNote } from "../components/mcp/RepoLink";
import { AvailableChip, UpdateActions, UpdateBlock, UpdateRows, type CheckState } from "../components/mcp/UpdateHint";
import { throttledSaid } from "../components/mcp/updateModel";
import { bindShared, errorText, storeNewCredentials, useProjects, useSecrets } from "../components/mcp/mcpData";
import {
  SECRET_MIN,
  argsFromText,
  checkView,
  credentialWords,
  currentTools,
  projectsSummary,
  rowsFromSettings,
  settingsFromRows,
  sharedAvailable,
  signInOutcomeSaid,
  signInView,
  sourceChip,
  stateView,
  toggledProjects,
  urlHost,
  validateRowsSaid,
  verdict,
  when,
  type RowErrors,
  type SettingRow,
} from "../components/mcp/mcpModel";
import styles from "../components/mcp/mcp.module.css";

type Tab = "overview" | "projects" | "settings" | "activity";
const TABS: Tab[] = ["overview", "projects", "settings", "activity"];

const sameSource = (a: McpSource | undefined, b: McpSource | undefined) => JSON.stringify(a) === JSON.stringify(b);

/** Check for updates (#2431): how often the page re-reads the server while its read runs, and for
 *  how long before it stops waiting (the registry read itself is bounded at 20 s). */
const POLL_EVERY_MS = 1500;
const POLL_FOR_MS = 30_000;
const NO_CHECK: CheckState = { requesting: false, note: "", error: "" };
const VERSION_FIELD = "mcp-source-version";

/** One mounted page per server: everything the page holds (the record, its errors, a tab's form,
 *  an open dialog) belongs to exactly the server in the URL. Navigating to another server mounts a
 *  fresh page, and a response still in flight for the old one lands on an unmounted page. */
export default function McpServer() {
  const { serverId = "" } = useParams();
  return <McpServerPage key={serverId} serverId={serverId} />;
}

function McpServerPage({ serverId }: { serverId: string }) {
  const t = useT();
  const brand = useBrand();
  const navigate = useNavigate();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab") as Tab | null;
  const tab: Tab = tabParam && TABS.includes(tabParam) ? tabParam : "overview";
  const setTab = (to: Tab) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (to === "overview") next.delete("tab");
        else next.set("tab", to);
        return next;
      },
      { replace: true },
    );
  const { name: projectName, color } = useProjects();
  const [detail, setDetail] = useState<McpServerDetail | null>(null);
  const [error, setError] = useState<Said>("");
  const [notFound, setNotFound] = useState(false);
  // #2472: the browser comes back from the provider with `?sign_in=<word>`: a full page load, so
  // the word is read once, here, and said as the page's first notice.
  const [arrived] = useState(() => signInOutcomeSaid(params.get("sign_in")));
  // A page that sends the operator here hands its notice over kept (`location.state.flash`).
  const [flash, setFlash] = useState<Said>(
    (location.state as { flash?: Said } | null)?.flash ?? (arrived?.ok ? arrived.words : ""),
  );
  const [actionError, setActionError] = useState<Said>(arrived && !arrived.ok ? arrived.words : "");
  const [busy, setBusy] = useState<string>("");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [ownFor, setOwnFor] = useState<McpProjectStatus | null>(null);
  const [check, setCheck] = useState<CheckState>(NO_CHECK);
  // Update… from Overview: the version Settings → Source opens with (#2431).
  const [prefill, setPrefill] = useState<string | null>(null);

  const badId = !MCP_ID_RE.test(serverId);
  // The newest request wins: a slower, older read (an action's reload racing the first load) never
  // replaces a newer answer, and nothing lands after the page is gone.
  const seq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const load = useCallback((): Promise<McpServerDetail | null> => {
    if (!MCP_ID_RE.test(serverId)) return Promise.resolve(null);
    const mine = ++seq.current;
    const current = () => mounted.current && mine === seq.current;
    return api.mcpServer(serverId).then(
      (d) => {
        if (!current() || d.server.id !== serverId) return null;
        setDetail(d);
        setError("");
        setNotFound(false);
        return d;
      },
      (e: unknown) => {
        if (!current()) return null;
        if ((e as { status?: number }).status === 404) setNotFound(true);
        else setError(errorText(e));
        return null;
      },
    );
  }, [serverId]);
  useEffect(() => {
    void load();
  }, [load]);

  // While the server says a registry read is running, re-read it (bounded): never a long request.
  const checking = !!detail?.server.update?.checking;
  const pollFrom = useRef(0);
  useEffect(() => {
    if (!checking) {
      pollFrom.current = 0;
      return;
    }
    if (!pollFrom.current) pollFrom.current = Date.now();
    const timer = window.setTimeout(() => {
      if (Date.now() - pollFrom.current >= POLL_FOR_MS) setCheck((c) => ({ ...c, note: keep("mcp.server.stillChecking") }));
      else void load();
    }, POLL_EVERY_MS);
    return () => window.clearTimeout(timer);
  }, [checking, detail, load]);

  const checkUpdates = async () => {
    if (!detail) return;
    const id = detail.server.id;
    setCheck({ requesting: true, note: "", error: "" });
    try {
      const r = await api.checkMcpUpdates(id);
      if (!mounted.current) return;
      setDetail((d) => (d && d.server.id === id ? { ...d, server: { ...d.server, update: r.update } } : d));
      setCheck({ requesting: false, note: r.started ? "" : throttledSaid(r.update, undefined, brand.name), error: "" });
      // A read of our own, newer than any already in flight: what the server holds now.
      void load();
    } catch (e) {
      if (mounted.current)
        setCheck({ requesting: false, note: "", error: keep("mcp.server.checkStartFailed", { error: errorText(e) }) });
    }
  };
  const updatePackage = (version: string) => {
    setPrefill(version);
    setTab("settings");
  };

  // Then the word leaves the address and the Projects tab (where the sign-in lives) opens.
  const outcomeWord = params.get("sign_in");
  useEffect(() => {
    if (outcomeWord === null) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete("sign_in");
        if (signInOutcomeSaid(outcomeWord)) next.set("tab", "projects");
        return next;
      },
      { replace: true },
    );
  }, [outcomeWord, setParams]);

  // Signing in leaves this page for the provider's and comes back to it (the callback's redirect).
  const signIn = async (id: string) => {
    setBusy("sign-in");
    setActionError("");
    try {
      const { authorize_url } = await api.startMcpSignIn(id);
      window.location.assign(authorize_url);
    } catch (e) {
      setActionError(errorText(e));
      setBusy("");
    }
  };

  const act = async (key: string, fn: () => Promise<unknown>, done?: Said) => {
    setBusy(key);
    setActionError("");
    try {
      await fn();
      if (done) setFlash(done);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      await load();
      setBusy("");
    }
  };

  if (notFound || badId)
    return (
      <div className={styles.page} data-testid="mcp-server-missing">
        <div className={styles.wrap}>
          <Link className={styles.back} to={MCP_PATH}>
            <ArrowLeft size={14} aria-hidden="true" /> {t("mcp.back.servers")}
          </Link>
          <div className={styles.empty}>
            <h2>{t("mcp.server.missing")}</h2>
            <p className={styles.note}>{t("mcp.server.missingBody")}</p>
          </div>
        </div>
      </div>
    );

  if (!detail)
    return (
      <div className={styles.page}>
        <div className={styles.wrap}>
          <Link className={styles.back} to={MCP_PATH}>
            <ArrowLeft size={14} aria-hidden="true" /> {t("mcp.back.servers")}
          </Link>
          {error ? (
            <div className={styles.alert} role="alert" data-testid="mcp-read-error">
              <h2>{t("mcp.server.loadFailed")}</h2>
              <p>{said(t, error)}</p>
              <button type="button" className={styles.ghost} onClick={() => void load()}>
                <RefreshCw size={14} aria-hidden="true" /> {t("mcp.list.retry")}
              </button>
            </div>
          ) : (
            <Loader kind="skeleton" label={t("mcp.server.loading")} rows={4} />
          )}
        </div>
      </div>
    );

  const s = detail.server;
  const st = stateView(s.state, projectName);
  const tools = currentTools(detail.checks, s.rev);
  const shared = sharedAvailable(detail);
  const every = detail.status.projects.map((r) => r.project_id);
  const enabledCount = detail.status.projects.filter((r) => r.enabled).length;
  const signIn_ = detail.status.sign_in;
  const signInV = signIn_ ? signInView(signIn_, undefined, brand.name) : null;
  // "Own credentials" is for credentials a project can hold itself; a sign-in is one per server.
  const ownable = s.settings.some((x) => x.kind === "credential");

  const runAll = () =>
    act("all", async () => {
      let n = 0;
      const total = 1 + detail.status.projects.filter((r) => r.credentials === "own").length;
      setFlash(keep("mcp.server.checkingN", { n: String(++n), total: String(total) }));
      await api.checkMcpServer(s.id, "shared");
      const fresh = await api.mcpServer(s.id);
      for (const r of fresh.status.projects) {
        if (r.credentials === "missing" || r.check === "passed") continue;
        setFlash(keep("mcp.server.checkingN", { n: String(++n), total: String(Math.max(total, n)) }));
        await api.checkMcpServer(s.id, r.project_id);
      }
      setFlash(keep("mcp.server.checksFinished"));
    });

  const menu: RowMenuEntry[] = [
    s.enabled
      ? {
          key: "disable",
          label: t("mcp.server.disable"),
          icon: <Power size={15} />,
          onSelect: () =>
            void act("toggle", () => api.updateMcpServer(s.id, { enabled: false }, s.updated_at), keep("mcp.server.disabledFlash")),
        }
      : {
          key: "enable",
          label: t("mcp.server.enableAgain"),
          icon: <Power size={15} />,
          onSelect: () => void act("toggle", () => api.updateMcpServer(s.id, { enabled: true }, s.updated_at), keep("mcp.server.enabledFlash")),
        },
    // A server added from a repository link updates from that link (#2427): read again, old → new.
    s.origin
      ? {
          key: "update-source",
          label: t("mcp.server.updateFromSource"),
          icon: <GitBranch size={15} />,
          onSelect: () => navigate(mcpServerUpdatePath(s.id)),
        }
      : {
          key: "update",
          label: s.transport === "stdio" ? t("mcp.update.package") : t("mcp.server.editSource"),
          icon: <Upload size={15} />,
          onSelect: () => setTab("settings"),
        },
    { key: "duplicate", label: t("mcp.server.duplicate"), icon: <Copy size={15} />, onSelect: () => setDuplicating(true) },
    "separator",
    { key: "remove", label: t("mcp.server.remove"), icon: <Trash2 size={15} />, danger: true, onSelect: () => setConfirmRemove(true) },
  ];

  return (
    <div className={styles.page} data-testid="mcp-server-page" data-server={s.name}>
      <div className={styles.wrap}>
        <Link className={styles.back} to={MCP_PATH}>
          <ArrowLeft size={14} aria-hidden="true" /> {t("mcp.back.servers")}
        </Link>
        <div className={styles.headRow}>
          <div className={styles.titleRow}>
            <span className={`${styles.mark} ${styles.markLg}`} aria-hidden="true">
              <Plug size={20} />
            </span>
            <div>
              <p className={styles.kicker}>
                <span className="nj-notch" aria-hidden="true" />
                {t("mcp.list.kickerLibrary")} <span aria-hidden="true">//</span> {t("mcp.list.kickerTools")}{" "}
                <span aria-hidden="true">//</span>{" "}
                <b>{s.name}</b>
              </p>
              <h1 className={styles.h1}>{s.label || s.name}</h1>
            </div>
          </div>
          <div className={styles.headActs}>
            <button type="button" className={styles.ghost} onClick={() => void runAll()} disabled={!!busy}>
              <RunAgainLabel busy={busy === "all"} label={t("mcp.server.runAll")} />
            </button>
            <RowMenu
              items={menu}
              title={s.label || s.name}
              sheetTitle={t("mcp.server.actions")}
              triggerLabel={t("mcp.server.more", { name: s.name })}
              triggerIcon={<MoreHorizontal size={16} aria-hidden="true" />}
              triggerClassName={styles.iconBtn}
              triggerTestId="mcp-server-menu"
            />
          </div>
        </div>
        <div className={styles.chips}>
          <StateWords tone={st.tone} words={st.words} testId="mcp-server-state" />
          <span className={styles.chip}>
            <Package size={13} aria-hidden="true" />
            {sourceChip(s.source)}
          </span>
          <span className={styles.chip}>{t("mcp.server.toolsChip", { n: String(tools.length || s.tool_count) })}</span>
          <span className={styles.chip}>{projectsSummary(s)}</span>
        </div>
        {flash && (
          <p className={styles.status} role="status" data-testid="mcp-flash">
            {said(t, flash)}
          </p>
        )}
        {actionError && (
          <p className={styles.error} role="alert" data-testid="mcp-action-error">
            {said(t, actionError)}
          </p>
        )}

        {!s.enabled && (
          <Panel rail="short" faceClassName={styles.face} data-testid="mcp-disabled">
            <Callsign title={t("mcp.row.disabled")} />
            <p className={styles.note}>
              {t("mcp.server.disabledBody", { on: String(enabledCount), total: String(every.length) })}
            </p>
            <div className={styles.btnRow}>
              <button
                type="button"
                className={styles.primary}
                disabled={!!busy}
                onClick={() => void act("toggle", () => api.updateMcpServer(s.id, { enabled: true }, s.updated_at), keep("mcp.server.enabledFlash"))}
              >
                <Power size={14} aria-hidden="true" /> {t("mcp.server.enableAgain")}
              </button>
              <button type="button" className={styles.ghost} onClick={() => setConfirmRemove(true)}>
                <Trash2 size={14} aria-hidden="true" /> {t("mcp.server.remove")}
              </button>
            </div>
          </Panel>
        )}

        <Tabs<Tab>
          label={t("mcp.server.sections")}
          value={tab}
          onChange={setTab}
          tabs={[
            { id: "overview", label: t("mcp.server.tabOverview") },
            { id: "projects", label: t("mcp.server.tabProjects", { n: String(every.length) }) },
            { id: "settings", label: t("mcp.server.tabSettings") },
            { id: "activity", label: t("mcp.server.tabActivity") },
          ]}
          panel={(section) =>
            section === "overview" ? (
              <Overview
                detail={detail}
                tools={tools}
                onCheck={() => void act("shared", () => api.checkMcpServer(s.id, "shared"))}
                busy={busy === "shared"}
                updates={check}
                onCheckUpdates={() => void checkUpdates()}
                onUpdate={updatePackage}
              />
            ) : section === "projects" ? (
              <Panel rail="short" faceClassName={styles.face}>
                <Callsign
                  title={t("mcp.server.projects")}
                  value={t("mcp.server.enabledOf", { on: String(enabledCount), total: String(every.length) })}
                />
                {signIn_ && signInV && (
                  <div className={styles.signIn} data-testid="mcp-sign-in" data-state={signInV.state}>
                    <div className={styles.signInHead}>
                      <span className={styles.cellLabel}>{t("mcp.server.signIn")}</span>
                      <StateWords tone={signInV.tone} words={signInV.words} testId="mcp-sign-in-state" />
                    </div>
                    <p className={styles.note}>{signInV.sub}</p>
                    <div className={styles.btnRow}>
                      {signInV.state !== "in" && (
                        <button
                          type="button"
                          className={styles.primary}
                          disabled={!!busy}
                          data-testid="mcp-sign-in-start"
                          onClick={() => void signIn(s.id)}
                        >
                          <LogIn size={14} aria-hidden="true" />{" "}
                          {busy === "sign-in" ? t("mcp.server.openingProvider") : t("mcp.server.signInStart")}
                        </button>
                      )}
                      {signIn_.signed_in && (
                        <button
                          type="button"
                          className={styles.ghost}
                          disabled={!!busy}
                          data-testid="mcp-sign-out"
                          onClick={() =>
                            void act("sign-out", async () => {
                              const out = await api.signOutMcp(s.id);
                              setFlash(out.revoked ? keep("mcp.server.signedOut") : keep("mcp.server.signedOutLocal"));
                            })
                          }
                        >
                          <LogOut size={14} aria-hidden="true" /> {t("mcp.server.signOut")}
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {every.length === 0 ? (
                  <p className={styles.note}>{t("mcp.server.noProjects")}</p>
                ) : (
                  <ul className={styles.ptbl} aria-label={t("mcp.server.projects")}>
                    <li className={styles.phead} aria-hidden="true">
                      <span>{t("mcp.server.colProject")}</span>
                      <span>{t("mcp.server.colCredentials")}</span>
                      <span>{t("mcp.server.colLastCheck")}</span>
                      <span>{t("mcp.server.colEnabled")}</span>
                      <span />
                    </li>
                    {detail.status.projects.map((r) => {
                      const cv = checkView(r.check, r.checked_at);
                      const pname = projectName(r.project_id);
                      const blocked = r.credentials === "missing";
                      return (
                        <li key={r.project_id} className={styles.prow} data-testid="mcp-project-row" data-project={r.project_id} data-check={r.check}>
                          <span className={styles.pname}>
                            <ProjectSquare color={color(r.project_id)} />
                            {pname}
                          </span>
                          <span className={styles.cell}>
                            <span className={styles.cellLabel}>{t("mcp.server.colCredentials")}</span>
                            {blocked ? (
                              <StateWords
                                tone="att"
                                words={signIn_ && !signIn_.signed_in ? t("mcp.signIn.out") : t("mcp.credentials.missing")}
                              />
                            ) : (
                              <span className={styles.cred}>
                                {signIn_ && !ownable ? t("mcp.server.sharedSignIn") : credentialWords(r.credentials)}
                              </span>
                            )}
                          </span>
                          <span className={styles.cell}>
                            <span className={styles.cellLabel}>{t("mcp.server.colLastCheck")}</span>
                            {blocked ? (
                              <span className={styles.note}>{t("mcp.server.notRun")}</span>
                            ) : (
                              <StateWords tone={cv.tone} words={cv.words} />
                            )}
                          </span>
                          <span className={styles.cell}>
                            <span className={styles.cellLabel}>{t("mcp.server.colEnabled")}</span>
                            <Switch
                              checked={r.enabled}
                              disabled={blocked || !!busy}
                              label={t("mcp.server.enabledFor", { project: pname })}
                              testId={`mcp-switch-${r.project_id}`}
                              onChange={(on) =>
                                void act(`sw-${r.project_id}`, () =>
                                  api.setMcpProjects(s.id, toggledProjects(s.projects, every, r.project_id, on), s.updated_at),
                                )
                              }
                            />
                          </span>
                          <span className={styles.acts}>
                            {blocked && shared && (
                              <button
                                type="button"
                                className={`${styles.ghost} ${styles.compact}`}
                                disabled={!!busy}
                                onClick={() =>
                                  void act(
                                    `bind-${r.project_id}`,
                                    () => bindShared(Object.fromEntries(r.missing.map((v) => [v, [r.project_id]]))),
                                    signIn_ && !ownable
                                      ? keep("mcp.server.boundSignIn", { project: pname })
                                      : keep("mcp.server.boundShared", { project: pname }),
                                  )
                                }
                              >
                                {t("mcp.server.useShared")}
                              </button>
                            )}
                            {r.credentials !== "none_needed" && ownable && (
                              <button
                                type="button"
                                className={`${styles.ghost} ${styles.compact}`}
                                disabled={!!busy}
                                onClick={() => setOwnFor(r)}
                              >
                                {blocked && <KeyRound size={14} aria-hidden="true" />}
                                {r.credentials === "own"
                                  ? t("mcp.server.editOwn")
                                  : blocked
                                    ? t("mcp.server.addOwn")
                                    : t("mcp.server.useOwn")}
                              </button>
                            )}
                            {!blocked && (
                              <button
                                type="button"
                                className={`${r.check === "stale" || r.check === "not_run" ? styles.primary : styles.ghost} ${styles.compact}`}
                                disabled={!!busy}
                                onClick={() => void act(`check-${r.project_id}`, () => api.checkMcpServer(s.id, r.project_id))}
                              >
                                <RunAgainLabel busy={busy === `check-${r.project_id}`} label={t("mcp.server.runCheck")} />
                              </button>
                            )}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <p className={styles.note}>
                  {rich(t("mcp.server.projectsNote"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
                </p>
              </Panel>
            ) : section === "settings" ? (
              <SettingsTab
                key={`${s.id}-${s.updated_at}-${prefill ?? ""}`}
                detail={detail}
                tools={tools}
                prefill={prefill}
                onSaved={(m) => {
                  setFlash(m);
                  setPrefill(null);
                  void load();
                }}
                updates={check}
                onCheckUpdates={() => void checkUpdates()}
              />
            ) : (
              <Activity detail={detail} projectName={projectName} />
            )
          }
        />
      </div>

      {confirmRemove && (
        <ConfirmDialog
          tag={t("mcp.server.removeTag")}
          title={t("mcp.server.removeTitle", { name: s.label || s.name })}
          confirmLabel={t("mcp.settings.remove")}
          danger
          busy={busy === "remove"}
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setBusy("remove");
            api.deleteMcpServer(s.id, s.updated_at).then(
              () => navigate(MCP_PATH),
              (e: unknown) => {
                setActionError(errorText(e));
                setConfirmRemove(false);
                setBusy("");
                void load();
              },
            );
          }}
        >
          <p>{t("mcp.server.removeBody")}</p>
        </ConfirmDialog>
      )}
      {duplicating && (
        <DuplicateDialog
          server={s}
          onCancel={(stays) => {
            setDuplicating(false);
            if (stays) setFlash(keep("mcp.server.notDuplicated", { stays }));
          }}
          onDuplicated={(copy, words) =>
            // The copy is enabled nowhere: its Projects tab is where it gets a binding and a check.
            navigate(`${mcpServerPath(copy.id)}?tab=projects`, { state: { flash: words } })
          }
          onStale={() => void load()}
        />
      )}
      {ownFor && (
        <OwnCredentialsDialog
          serverId={s.id}
          row={ownFor}
          variables={[...new Set(s.settings.flatMap((x) => (x.kind === "credential" ? [x.variable] : [])))]}
          projectName={projectName(ownFor.project_id)}
          onClose={(saved) => {
            setOwnFor(null);
            if (saved) {
              setFlash(keep("mcp.server.ownSaved", { project: projectName(ownFor.project_id) }));
              void load();
            }
          }}
        />
      )}
    </div>
  );
}

function Overview({
  detail,
  tools,
  onCheck,
  busy,
  updates,
  onCheckUpdates,
  onUpdate,
}: {
  detail: McpServerDetail;
  tools: string[];
  onCheck: () => void;
  busy: boolean;
  updates: CheckState;
  onCheckUpdates: () => void;
  onUpdate: (version: string) => void;
}) {
  const t = useT();
  const s = detail.server;
  const src = s.source;
  const installed = s.installed as { source?: McpSource; integrity?: string; installed_at?: number } | null;
  return (
    <div className={styles.stepGrid}>
      <Panel rail="short" faceClassName={styles.face} data-testid="mcp-tools">
        <Callsign title={t("mcp.report.tools")} value={tools.length ? `${tools.length}` : t("mcp.server.noneChecked")} />
        {tools.length ? (
          <>
            <ul className={styles.toolList} aria-label={t("mcp.report.tools")}>
              {tools.map((tool) => (
                <li key={tool}>{tool}</li>
              ))}
            </ul>
            <p className={styles.note}>
              {rich(t("mcp.server.toolsNote", protect({ name: s.name, tool: tools[0] })), [
                (x) => <code>{x}</code>,
                (x) => <code>{x}</code>,
              ])}
            </p>
          </>
        ) : (
          <>
            <p className={styles.note}>{t("mcp.server.toolsEmpty")}</p>
            <div className={styles.btnRow}>
              <button type="button" className={styles.primary} onClick={onCheck} disabled={busy}>
                <RunAgainLabel busy={busy} label={t("mcp.server.runCheck")} />
              </button>
            </div>
          </>
        )}
      </Panel>
      <Panel rail="short" faceClassName={styles.face} data-testid="mcp-overview-source">
        <Callsign title={t("mcp.list.colSource")} value={src.kind} />
        <dl className={styles.kv}>
          {src.kind === "remote" ? (
            <>
              <dt>{t("mcp.facts.url")}</dt>
              <dd className={styles.mono}>{src.url}</dd>
              <dt>{t("mcp.facts.host")}</dt>
              <dd className={styles.mono}>{urlHost(src.url)}</dd>
            </>
          ) : (
            <>
              <dt>{src.kind === "go" ? t("mcp.server.module") : t("mcp.facts.package")}</dt>
              <dd className={styles.mono}>{src.package}</dd>
              <dt>{t("mcp.server.version")}</dt>
              <dd className={styles.mono}>
                {src.version}
                <AvailableChip update={s.update} />
              </dd>
              <dt>{t("mcp.facts.install")}</dt>
              <dd>
                {installed && sameSource(installed.source, src) ? (
                  <StateWords tone="up" words={t("mcp.server.installedAt", { when: when(installed.installed_at) })} />
                ) : (
                  <StateWords tone="att" words={t("mcp.server.notInstalled")} />
                )}
              </dd>
            </>
          )}
          <dt>{t("mcp.facts.transport")}</dt>
          <dd>{s.transport === "http" ? t("mcp.server.streamable") : t("mcp.source.stdio")}</dd>
          <dt>{t("mcp.server.sharedCheck")}</dt>
          <dd>
            <StateWords
              tone={detail.status.shared.check === "passed" ? "up" : "idle"}
              words={detail.status.shared.check === "passed" ? t("mcp.check.passed") : t("mcp.server.sharedNotPassed")}
            />
          </dd>
          <UpdateRows server={s} check={updates} />
        </dl>
        <UpdateActions server={s} check={updates} onCheck={onCheckUpdates} onUpdate={onUpdate} />
      </Panel>
    </div>
  );
}

function Activity({ detail, projectName }: { detail: McpServerDetail; projectName: (id: string) => string }) {
  const t = useT();
  if (!detail.checks.length)
    return (
      <Panel rail="short" faceClassName={styles.face}>
        <Callsign title={t("mcp.server.tabActivity")} />
        <p className={styles.note}>{t("mcp.server.noChecks")}</p>
      </Panel>
    );
  return (
    <Panel rail="short" faceClassName={styles.face}>
      <Callsign title={t("mcp.server.tabActivity")} value={t("mcp.server.checksNewest")} />
      <ol className={styles.activity} data-testid="mcp-activity">
        {detail.checks.map((c, i) => {
          const v = verdict(c);
          const scope = c.scope === "shared" ? t("mcp.server.sharedCredentials") : projectName(c.scope);
          return (
            <li key={`${c.at}-${i}`} className={styles.actRow} data-outcome={c.outcome}>
              <div className={styles.actHead}>
                <span className={styles.mono}>{when(c.at)}</span>
                <span>{scope}</span>
                <StateWords tone={v.tone} words={v.words} />
                <span className={styles.note}>
                  {c.rev !== detail.server.rev
                    ? t("mcp.server.revisionEarlier", { rev: String(c.rev) })
                    : t("mcp.server.revision", { rev: String(c.rev) })}
                </span>
              </div>
              <Disclosure summary={t("mcp.server.steps")}>
                <CheckReport row={c} project={c.scope === "shared" ? undefined : scope} />
              </Disclosure>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

function SettingsTab({
  detail,
  tools,
  prefill,
  onSaved,
  updates,
  onCheckUpdates,
}: {
  detail: McpServerDetail;
  tools: string[];
  /** Update… (#2431): open with the published release in the version field, focused. */
  prefill: string | null;
  onSaved: (message: Said) => void;
  updates: CheckState;
  onCheckUpdates: () => void;
}) {
  const t = useT();
  const s = detail.server;
  const secretsState = useSecrets();
  const [rows, setRows] = useState<SettingRow[]>(() => rowsFromSettings(s.settings));
  const [rowErrors, setRowErrors] = useState<Record<string, RowErrors>>({});
  const [argsText, setArgsText] = useState(s.args.join("\n"));
  const [url, setUrl] = useState(s.source.kind === "remote" ? s.source.url : "");
  const [version, setVersion] = useState(
    s.source.kind === "remote" ? "" : (s.source.kind !== "go" && prefill) || s.source.version,
  );
  // Update…: the field takes the published release and the focus; nothing is saved until Save.
  const offerVersion = (v: string) => {
    setVersion(v);
    document.getElementById(VERSION_FIELD)?.focus();
  };
  useEffect(() => {
    if (prefill) document.getElementById(VERSION_FIELD)?.focus();
  }, [prefill]);
  const [probeTool, setProbeTool] = useState(s.probe?.tool ?? "");
  const [probeArgs, setProbeArgs] = useState(s.probe ? JSON.stringify(s.probe.arguments) : "{}");
  const [confirmWrite, setConfirmWrite] = useState(s.probe?.confirmed_write ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [facts, setFacts] = useState<McpReviewFacts | null>(null);
  const installed = s.installed as { source?: McpSource } | null;
  const needsInstall = s.transport === "stdio" && !(installed && sameSource(installed.source, s.source));

  const probeBad = useMemo(() => {
    if (!probeTool) return false;
    try {
      const v = JSON.parse(probeArgs || "{}");
      return !(v && typeof v === "object" && !Array.isArray(v));
    } catch {
      return true;
    }
  }, [probeTool, probeArgs]);
  const probeError = probeBad ? t("mcp.server.probeArgsObject") : "";

  const save = async () => {
    const errs = validateRowsSaid(rows, s.transport, secretsState.names);
    setRowErrors(errs);
    if (Object.keys(errs).length || probeError) return;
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
      const source: McpSource =
        s.source.kind === "remote" ? { kind: "remote", url: url.trim() } : { ...s.source, version: version.trim() };
      await api.updateMcpServer(
        s.id,
        {
          settings: settingsFromRows(stored.rows, s.transport),
          ...(s.transport === "stdio" ? { args: argsFromText(argsText) } : {}),
          probe: probeTool
            ? { tool: probeTool, arguments: JSON.parse(probeArgs || "{}"), confirmed_write: confirmWrite }
            : null,
          ...(sameSource(source, s.source) ? {} : { source }),
        },
        s.updated_at,
      );
      onSaved(
        sameSource(source, s.source) ? keep("mcp.server.savedStale") : keep("mcp.server.savedVersion"),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  // Polled operations (#2163 P1b): resolving or installing a package can take minutes.
  const reviewOp = useMcpOperation();
  const installOp = useMcpOperation();
  const review = async () => {
    setBusy(true);
    setError("");
    try {
      const reviewed = await reviewOp(`${s.id}@${s.updated_at}`, (rid) => api.reviewMcpServer(s.id, rid));
      if (reviewed) setFacts(reviewed);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const install = async () => {
    if (!facts) return;
    setBusy(true);
    setError("");
    try {
      const done = await installOp(`${s.id}:${facts.review_id}`, (rid) => api.installMcpServer(s.id, facts.review_id, rid));
      if (!done) return;
      onSaved(keep("mcp.server.installedFlash"));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.valueCell}>
      {needsInstall && (
        <Panel rail="short" faceClassName={styles.face} data-testid="mcp-install-panel">
          <Callsign title={t("mcp.facts.install")} value={s.source.kind === "remote" ? "" : `${s.source.package} ${s.source.version}`} />
          {!facts ? (
            <>
              <p className={styles.note}>
                {s.source.kind === "go" ? t("mcp.server.notBuilt") : t("mcp.server.notInstalledYet")}
              </p>
              <div className={styles.btnRow}>
                <button type="button" className={styles.primary} onClick={() => void review()} disabled={busy}>
                  {busy ? t("mcp.server.reviewing") : t("mcp.next.review")}
                </button>
              </div>
              {busy && (
                <p className={styles.note} role="status" data-testid="mcp-op-note">
                  {s.source.kind === "go" ? t("mcp.server.reviewingGo") : t("mcp.server.reviewingPackage")}
                </p>
              )}
            </>
          ) : (
            <>
              <ReviewFacts facts={facts} />
              <Caution title={t("mcp.caution.code")}>{t("mcp.caution.codeBody")}</Caution>
              <div className={styles.btnRow}>
                <button type="button" className={styles.primary} onClick={() => void install()} disabled={busy}>
                  <Package size={14} aria-hidden="true" /> {busy ? t("mcp.server.installing") : t("mcp.server.install")}
                </button>
              </div>
              {busy && (
                <p className={styles.note} role="status" data-testid="mcp-op-note">
                  {s.source.kind === "go" ? t("mcp.server.buildCarriesOn") : t("mcp.server.installCarriesOn")}
                </p>
              )}
            </>
          )}
        </Panel>
      )}
      <Panel rail="short" faceClassName={styles.face}>
        <Callsign title={t("mcp.server.settingsTitle")} value={t("mcp.server.settingsShared")} />
        <SettingsEditor
          rows={rows}
          onChange={setRows}
          transport={s.transport}
          serverName={s.name}
          secrets={secretsState.secrets}
          errors={rowErrors}
          disabled={busy}
        />
        {s.transport === "stdio" && (
          <Field
            as="textarea"
            label={t("mcp.server.arguments")}
            mono
            rows={2}
            value={argsText}
            onChange={(e) => setArgsText(e.target.value)}
            hint={t("mcp.server.argumentsHint")}
          />
        )}
      </Panel>
      <Panel rail="short" faceClassName={styles.face} data-testid="mcp-probe">
        <Callsign title={t("mcp.step.probe")} value={probeTool ? probeTool : t("mcp.server.probeNone")} />
        {tools.length === 0 && !probeTool ? (
          <p className={styles.note}>{t("mcp.server.probeEmpty")}</p>
        ) : (
          <div className={styles.probe}>
            <Field as="select" label={t("mcp.server.probeTool")} mono value={probeTool} onChange={(e) => setProbeTool(e.target.value)}>
              <option value="">{t("mcp.server.noProbe")}</option>
              {tools.map((tool) => (
                <option key={tool} value={tool}>
                  {tool}
                </option>
              ))}
              {probeTool && !tools.includes(probeTool) && (
                <option value={probeTool}>{t("mcp.server.probeNotInCheck", { tool: probeTool })}</option>
              )}
            </Field>
            {probeTool && (
              <>
                <Field
                  as="textarea"
                  label={t("mcp.server.probeArgs")}
                  mono
                  rows={2}
                  value={probeArgs}
                  onChange={(e) => setProbeArgs(e.target.value)}
                  error={probeError || undefined}
                />
                <label className={styles.confirm}>
                  <input type="checkbox" checked={confirmWrite} onChange={(e) => setConfirmWrite(e.target.checked)} />
                  <span>{rich(t("mcp.server.probeWrite"), [(x) => <b>{x}</b>])}</span>
                </label>
                <p className={styles.note}>{rich(t("mcp.server.probeReadOnly"), [(x) => <code>{x}</code>])}</p>
              </>
            )}
          </div>
        )}
      </Panel>
      <Panel rail="short" faceClassName={styles.face} data-testid="mcp-source-panel">
        <Callsign title={t("mcp.list.colSource")} value={s.source.kind} />
        {s.origin && <OriginNote origin={s.origin} source={s.source} />}
        <UpdateBlock server={s} check={updates} onCheck={onCheckUpdates} onUpdate={offerVersion} alwaysOfferSource />
        {s.source.kind === "remote" ? (
          <Field
            label={t("mcp.server.serverUrl")}
            mono
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            hint={t("mcp.server.httpsOnly")}
          />
        ) : s.source.kind === "go" ? null : (
          // A Go module's version is never typed in (#2427): only Update from source changes it.
          <Field
            id={VERSION_FIELD}
            label={t("mcp.server.versionOf", { package: s.source.package })}
            mono
            value={version}
            onChange={(e) => setVersion(e.target.value)}
            hint={s.origin ? t("mcp.server.versionHintOrigin") : t("mcp.server.versionHint")}
          />
        )}
        {!s.update && s.origin && (
          // No installed version to compare (#2431): #2427's Update from source on its own.
          <div className={styles.btnRow}>
            <Link className={styles.ghost} to={mcpServerUpdatePath(s.id)} data-testid="mcp-update-from-source">
              <GitBranch size={14} aria-hidden="true" /> {t("mcp.update.fromSource")}
            </Link>
          </div>
        )}
      </Panel>
      <p className={styles.note}>{t("mcp.server.saveNote")}</p>
      {error && (
        <p className={styles.error} role="alert">
          {said(t, error)}
        </p>
      )}
      <div className={styles.btnRow}>
        <button type="button" className={styles.primary} onClick={() => void save()} disabled={busy} data-testid="mcp-settings-save">
          {busy ? t("mcp.server.saving") : t("mcp.server.save")}
        </button>
      </div>
    </div>
  );
}

/** A project's OWN credential values: write-only fields, sent once, never read back. */
function OwnCredentialsDialog({
  serverId,
  row,
  variables,
  projectName,
  onClose,
}: {
  serverId: string;
  row: McpProjectStatus;
  variables: string[];
  projectName: string;
  onClose: (saved: boolean) => void;
}) {
  const t = useT();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const ok = variables.every((v) => (values[v] ?? "").length >= SECRET_MIN && values[v] === values[v].trim());
  return (
    <ConfirmDialog
      tag={row.credentials === "own" ? t("mcp.server.editOwn") : t("mcp.server.ownTag")}
      title={t("mcp.server.ownTitle", { project: projectName })}
      confirmLabel={busy ? t("mcp.server.saving") : t("mcp.server.save")}
      confirmDisabled={!ok || busy}
      busy={busy}
      onCancel={() => onClose(false)}
      onConfirm={() => {
        setBusy(true);
        setError("");
        api.setMcpOwnCredentials(serverId, row.project_id, values).then(
          () => onClose(true),
          (e: unknown) => {
            setError(errorText(e));
            setBusy(false);
          },
        );
      }}
    >
      <div className={styles.ownForm}>
        <p className={styles.note}>{t("mcp.server.ownNote", { project: projectName })}</p>
        {variables.map((v) => (
          <Field
            key={v}
            label={v}
            mono
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={values[v] ?? ""}
            onChange={(e) => setValues((prev) => ({ ...prev, [v]: e.target.value }))}
            hint={t("mcp.rows.secretMin", { min: String(SECRET_MIN) })}
          />
        ))}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </div>
    </ConfirmDialog>
  );
}
