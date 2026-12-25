/** Library → Artifacts (#1932 P2, board 1): every file and static site the agents published, newest
 *  first, with what it is, who made it (agent, session, project, mission), its latest revision and
 *  size, and whether it is PRIVATE or PUBLIC — the one list to audit and revoke public links.
 *
 *  The filters live in the URL (`?q=&project=&session=&mission=&kind=&visibility=`), so a filtered
 *  view is a link (Settings → Artifacts links `?visibility=public`). The server filters and pages;
 *  this page never filters a loaded page itself. On a phone search and the two segments stay
 *  inline, and project, session and mission sit behind one button (decision 10). */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  Copy,
  ExternalLink,
  Folder,
  MoreHorizontal,
  Search,
  SlidersHorizontal,
  Crosshair,
  X,
  Power,
  Ban,
  Trash2,
  FileText,
} from "lucide-react";

import { useBrand } from "../app/brand";
import { ApiError, api, isApiTunneled } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { useIsMobile } from "../lib/useIsMobile";
import { artifactPath, hostedArtifactPath, workflowPath } from "../lib/routes";
import { appUrl } from "../lib/appBase";
import { settingsPath } from "./settingsTabs";
import type {
  Artifact,
  ArtifactKind,
  ArtifactPage,
  ArtifactSettings,
  ArtifactSource,
  ArtifactVisibility,
} from "../types/artifacts";
import { Callsign, Panel } from "../components/hud/Panel";
import { Chip, Seg } from "../components/hud/Controls";
import { Loader } from "../components/hud/Loader";
import { Readout } from "../components/hud/Meters";
import { RowMenu, type RowMenuEntry } from "../components/sidebar/RowMenu";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import {
  KindTag,
  LinkFacts,
  VisibilityTag,
} from "../components/artifacts/ArtifactBits";
import { StoreGauge } from "../components/artifacts/StoreGauge";
import { ArtifactsViewTabs } from "../components/artifacts/ArtifactsViewTabs";
import { useArtifactNames } from "../components/artifacts/useArtifactNames";
import { usePeerNames } from "../components/artifacts/usePeerNames";
import { copyProvenance, isPeerCopyKey } from "../components/artifacts/remoteRepoModel";
import {
  absoluteLink,
  ago,
  filesLabel,
  formatSize,
  revLabel,
} from "../components/artifacts/artifactModel";
import styles from "../components/artifacts/artifacts.module.css";

type KindF = "all" | ArtifactKind;
type VisF = "all" | ArtifactVisibility;
type SourceF = "all" | ArtifactSource;
const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error
    ? e.message
    : keep("artifacts.failed");

export default function Artifacts() {
  const t = useT();
  const brand = useBrand();
  const bold = (s: string) => <b>{s}</b>;
  const SOURCE_WORDS: Record<ArtifactSource, string> = {
    workflow: t("artifacts.source.workflow"),
    session: t("artifacts.source.session"),
  };
  const mobile = useIsMobile();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const project = params.get("project") ?? "";
  const session = params.get("session") ?? "";
  const mission = params.get("mission") ?? "";
  const kind = (params.get("kind") as KindF | null) ?? "all";
  const vis = (params.get("visibility") as VisF | null) ?? "all";
  const sourceParam = params.get("source");
  const source: SourceF =
    sourceParam === "workflow" || sourceParam === "session" ? sourceParam : "all";
  const qParam = params.get("q") ?? "";
  const [q, setQ] = useState(qParam);
  const [page, setPage] = useState<ArtifactPage | null>(null);
  const [settings, setSettings] = useState<ArtifactSettings | null>(null);
  const [error, setError] = useState<Said>("");
  const [status, setStatus] = useState<Said>("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [confirm, setConfirm] = useState<{
    kind: "revoke" | "delete";
    a: Artifact;
    returnTo: HTMLElement | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);

  const setParam = useCallback(
    (key: string, value: string) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value && value !== "all") next.set(key, value);
          else next.delete(key);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  // The search box writes the URL a beat after typing stops.
  useEffect(() => {
    if (q === qParam) return;
    const timer = window.setTimeout(() => setParam("q", q.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [q, qParam, setParam]);

  const query = useMemo(
    () => ({
      project: project || undefined,
      session: session || undefined,
      mission: mission || undefined,
      kind: kind === "all" ? undefined : kind,
      visibility: vis === "all" ? undefined : vis,
      source: source === "all" ? undefined : source,
      q: qParam || undefined,
    }),
    [project, session, mission, kind, vis, source, qParam],
  );

  const load = useCallback(() => {
    const gen = ++generation.current;
    return api.artifacts(query).then(
      (next) => {
        if (gen !== generation.current) return;
        setPage(next);
        setError("");
      },
      (e: unknown) => {
        if (gen === generation.current) setError(message(e));
      },
    );
  }, [query]);
  useEffect(() => {
    load().catch(() => {});
  }, [load]);
  const loadSettings = useCallback(
    () =>
      api
        .artifactSettings()
        .then(setSettings)
        .catch(() => {}),
    [],
  );
  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const loadMore = async () => {
    if (!page?.next_cursor || loadingMore) return;
    setLoadingMore(true);
    const gen = generation.current;
    try {
      const next = await api.artifacts({ ...query, cursor: page.next_cursor });
      if (gen === generation.current)
        setPage({ ...next, items: [...page.items, ...next.items] });
    } catch (e) {
      setError(message(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const items = useMemo(() => page?.items ?? [], [page]);
  // A copy from a peer's repository (#2347 P2) carries `peer:<id>`, no session: never asked for.
  const names = useArtifactNames(
    useMemo(
      () =>
        items
          .filter((a) => !a.provenance && !isPeerCopyKey(a.origin.session_key))
          .map((a) => a.origin.session_key),
      [items],
    ),
  );
  const peerName = usePeerNames(items.some((a) => !!a.provenance));

  const copy = async (a: Artifact) => {
    try {
      await navigator.clipboard.writeText(
        absoluteLink(a.public_url ?? a.url, window.location.origin),
      );
      setStatus(keep("artifacts.status.copied", { title: a.title }));
    } catch {
      setStatus(keep("artifacts.status.copyFailed"));
    }
  };

  const act = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    try {
      if (confirm.kind === "revoke") {
        await api.revokeArtifact(confirm.a.id);
        setStatus(keep("artifacts.status.revoked", { title: confirm.a.title }));
      } else {
        await api.deleteArtifact(confirm.a.id);
        setStatus(keep("artifacts.status.deleted", { title: confirm.a.title }));
      }
      setConfirm(null);
      await Promise.all([load(), loadSettings()]);
    } catch (e) {
      setStatus(message(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  const filtered = !!(
    project ||
    session ||
    mission ||
    qParam ||
    kind !== "all" ||
    vis !== "all" ||
    source !== "all"
  );
  const clearAll = () => {
    setQ("");
    setParams(new URLSearchParams(), { replace: true });
  };
  const hiddenActive = [project, session, mission].filter(Boolean).length;

  const chips: { key: string; label: string; title: string; clear: () => void }[] = [];
  if (vis !== "all")
    chips.push({
      key: "visibility",
      // The URL's own value when it is neither (a hand-edited link).
      label:
        vis === "public"
          ? t("artifacts.chip.public")
          : vis === "private"
            ? t("artifacts.chip.private")
            : vis,
      title: t("artifacts.chip.clearVisibility"),
      clear: () => setParam("visibility", ""),
    });
  if (source !== "all")
    chips.push({
      key: "source",
      label: SOURCE_WORDS[source],
      title: t("artifacts.chip.clearSource"),
      clear: () => setParam("source", ""),
    });
  if (kind !== "all")
    chips.push({
      key: "kind",
      label: kind === "site" ? t("artifacts.kind.sites") : t("artifacts.kind.files"),
      title: t("artifacts.chip.clearKind"),
      clear: () => setParam("kind", ""),
    });
  if (project)
    chips.push({
      key: "project",
      label: names.project(project) ?? project,
      title: t("artifacts.chip.clearProject"),
      clear: () => setParam("project", ""),
    });
  if (session)
    chips.push({
      key: "session",
      label: names.session(session) ?? session,
      title: t("artifacts.chip.clearSession"),
      clear: () => setParam("session", ""),
    });
  if (mission)
    chips.push({
      key: "mission",
      label: names.mission(mission) ?? mission,
      title: t("artifacts.chip.clearMission"),
      clear: () => setParam("mission", ""),
    });
  if (qParam)
    chips.push({
      key: "q",
      label: t("artifacts.chip.query", { q: qParam }),
      title: t("artifacts.chip.clearQuery"),
      clear: () => setQ(""),
    });

  const sessionOptions = useMemo(() => {
    const keys = [
      ...new Set(
        items.map((a) => a.origin.session_key).filter((k) => !isPeerCopyKey(k)),
      ),
    ];
    if (session && !keys.includes(session)) keys.unshift(session);
    return keys;
  }, [items, session]);

  const selects = (
    <>
      <select
        className={`nj-field ${styles.select}`}
        aria-label={t("artifacts.filter.project")}
        value={project}
        onChange={(e) => setParam("project", e.target.value)}
      >
        <option value="">{t("artifacts.filter.allProjects")}</option>
        {names.projects.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
        {project && !names.projects.some((p) => p.id === project) && (
          <option value={project}>{project}</option>
        )}
      </select>
      <select
        className={`nj-field ${styles.select}`}
        aria-label={t("artifacts.filter.session")}
        value={session}
        onChange={(e) => setParam("session", e.target.value)}
      >
        <option value="">{t("artifacts.filter.allSessions")}</option>
        {sessionOptions.map((k) => (
          <option key={k} value={k}>
            {names.session(k) ?? k}
          </option>
        ))}
      </select>
      <select
        className={`nj-field ${styles.select}`}
        aria-label={t("artifacts.filter.mission")}
        value={mission}
        onChange={(e) => setParam("mission", e.target.value)}
      >
        <option value="">{t("artifacts.filter.allMissions")}</option>
        {names.missions.map((m) => (
          <option key={m.id} value={m.id}>
            {m.title}
          </option>
        ))}
        {mission && !names.missions.some((m) => m.id === mission) && (
          <option value={mission}>{mission}</option>
        )}
      </select>
    </>
  );

  const rowMenu = (a: Artifact): RowMenuEntry[] => [
    {
      key: "details",
      label: t("artifacts.menu.details"),
      icon: <FileText size={15} />,
      onSelect: () => navigate(artifactPath(a.id)),
    },
    ...(a.visibility === "public"
      ? [
          {
            key: "revoke",
            label: t("artifacts.menu.revoke"),
            icon: <Ban size={15} />,
            danger: true,
            onSelect: () =>
              setConfirm({
                kind: "revoke",
                a,
                returnTo: document.activeElement as HTMLElement | null,
              }),
          },
        ]
      : []),
    {
      key: "delete",
      label: t("artifacts.menu.delete"),
      icon: <Trash2 size={15} />,
      danger: true,
      onSelect: () =>
        setConfirm({
          kind: "delete",
          a,
          returnTo: document.activeElement as HTMLElement | null,
        }),
    },
  ];

  const enabled = settings?.enabled;
  const nothingAtAll = page !== null && page.total === 0 && !filtered;

  return (
    <div className={styles.page} data-testid="artifacts-page">
      <div className={styles.wrap}>
        <div>
          <p className={styles.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            {rich(t("artifacts.page.kicker"), [
              (s) => <span aria-hidden="true">{s}</span>,
              (s) => <b>{s}</b>,
            ])}
          </p>
          <h1 className={styles.h1}>{t("artifacts.page.title")}</h1>
        </div>
        <ArtifactsViewTabs value="mine" />
        <div className={styles.headRow}>
          <p className={styles.lede}>{t("artifacts.page.lede")}</p>
          {settings && (
            <div className={styles.totals} data-testid="artifacts-totals">
              <div className={styles.total}>
                <Readout value={settings.artifacts} small />
                <span className={styles.cap}>{t("artifacts.totals.artifacts")}</span>
              </div>
              <div className={styles.total}>
                <Readout value={settings.public} small />
                <span className={styles.cap}>{t("artifacts.totals.publicLinks")}</span>
              </div>
              <div className={styles.total}>
                <StoreGauge
                  bytes={settings.bytes}
                  total={settings.caps.total_bytes}
                />
                <span className={styles.cap}>
                  {t("artifacts.totals.used", {
                    used: formatSize(settings.bytes),
                    total: formatSize(settings.caps.total_bytes),
                  })}
                </span>
              </div>
            </div>
          )}
        </div>

        {nothingAtAll && enabled === false ? (
          <Panel
            faceClassName={styles.face}
            tone="quiet"
            rail="short"
            className={styles.empty}
            data-testid="artifacts-off"
          >
            <Callsign title={t("artifacts.page.title")} value={t("artifacts.off.callsign")} />
            <h3>{t("artifacts.off.title")}</h3>
            <p className={styles.note}>{t("artifacts.off.note", { product: brand.name })}</p>
            <ul className={styles.bullets}>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>
                  {rich(t("artifacts.off.publish", protect({ product: brand.name })), [bold])}
                </span>
              </li>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>{rich(t("artifacts.off.private"), [bold])}</span>
              </li>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>{rich(t("artifacts.off.share"), [bold])}</span>
              </li>
            </ul>
            <div className={styles.btnRow}>
              <Link className={styles.primary} to={settingsPath("artifacts")}>
                <Power size={14} aria-hidden="true" />
                {t("artifacts.off.turnOn")}
              </Link>
            </div>
          </Panel>
        ) : nothingAtAll ? (
          <Panel
            faceClassName={styles.face}
            tone="quiet"
            rail="none"
            className={styles.empty}
            data-testid="artifacts-none"
          >
            <Callsign title={t("artifacts.page.title")} value={t("artifacts.none.callsign")} />
            <h3>{t("artifacts.none.title")}</h3>
            <ul className={styles.bullets}>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>{rich(t("artifacts.none.ask"), [bold])}</span>
              </li>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>{rich(t("artifacts.none.turnOn"), [bold])}</span>
              </li>
              <li>
                <span className={styles.sq} aria-hidden="true" />
                <span>{rich(t("artifacts.none.find"), [bold])}</span>
              </li>
            </ul>
          </Panel>
        ) : (
          <>
            <div
              className={styles.filters}
              role="search"
              data-testid="artifacts-filters"
            >
              <label className={styles.search}>
                <Search
                  size={14}
                  className={styles.searchIcon}
                  aria-hidden="true"
                />
                <input
                  className="nj-field"
                  type="search"
                  placeholder={t("artifacts.filter.searchPlaceholder")}
                  aria-label={t("artifacts.filter.search")}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
              </label>
              {!mobile && selects}
              {/* Where it came from (#2626): a workflow's run, or a session you ran. */}
              <Seg<SourceF>
                label={t("artifacts.filter.source")}
                value={source}
                onChange={(v) => setParam("source", v)}
                options={[
                  { value: "all", label: t("artifacts.filter.all") },
                  { value: "workflow", label: SOURCE_WORDS.workflow },
                  { value: "session", label: SOURCE_WORDS.session },
                ]}
              />
              <Seg<KindF>
                label={t("artifacts.filter.kind")}
                value={kind}
                onChange={(v) => setParam("kind", v)}
                options={[
                  { value: "all", label: t("artifacts.filter.all") },
                  { value: "site", label: t("artifacts.kind.sites") },
                  { value: "file", label: t("artifacts.kind.files") },
                ]}
              />
              <Seg<VisF>
                label={t("artifacts.filter.visibility")}
                value={vis}
                onChange={(v) => setParam("visibility", v)}
                options={[
                  { value: "all", label: t("artifacts.filter.all") },
                  { value: "private", label: t("artifacts.filter.private") },
                  { value: "public", label: t("artifacts.filter.public") },
                ]}
              />
              {mobile && (
                <>
                  <button
                    type="button"
                    className={styles.moreFilters}
                    aria-expanded={moreOpen}
                    onClick={() => setMoreOpen((v) => !v)}
                    data-testid="artifacts-more-filters"
                  >
                    <SlidersHorizontal size={14} aria-hidden="true" />
                    {hiddenActive
                      ? t("artifacts.filter.moreCount", { n: String(hiddenActive) })
                      : t("artifacts.filter.more")}
                  </button>
                  {moreOpen && (
                    <div className={styles.moreSelects}>{selects}</div>
                  )}
                </>
              )}
            </div>

            {chips.length > 0 && (
              <div
                className={styles.activeRow}
                data-testid="artifacts-active-filters"
              >
                <span className={styles.lbl}>{t("artifacts.filter.filteredBy")}</span>
                {chips.map((c) => (
                  <Chip
                    key={c.key}
                    on
                    onClick={c.clear}
                    title={c.title}
                  >
                    <span className={styles.chipX}>
                      {c.label}
                      <X size={12} aria-hidden="true" />
                    </span>
                  </Chip>
                ))}
                {page && settings && (
                  <span className={styles.count}>
                    {t("artifacts.filter.count", {
                      shown: String(page.total),
                      total: String(settings.artifacts),
                    })}
                  </span>
                )}
              </div>
            )}

            {error && (
              <p className={styles.error} role="alert">
                {said(t, error)}
              </p>
            )}
            {page === null && !error ? (
              <Loader
                kind="acquire"
                label={t("artifacts.list.acquiring")}
                testId="artifacts-loading"
              />
            ) : page && items.length === 0 ? (
              <div className={styles.info} data-testid="artifacts-no-match">
                <Search size={16} aria-hidden="true" />
                <p>{t("artifacts.list.noMatch")}</p>
                <div className={styles.btnRow}>
                  <button
                    type="button"
                    className={styles.ghost}
                    onClick={clearAll}
                  >
                    {t("artifacts.list.clearFilters")}
                  </button>
                </div>
              </div>
            ) : (
              <div className={styles.list} role="list" aria-label={t("artifacts.page.title")}>
                <div className={styles.lhead} aria-hidden="true">
                  <span>{t("artifacts.list.kind")}</span>
                  <span>{t("artifacts.list.title")}</span>
                  <span>{t("artifacts.list.madeBy")}</span>
                  <span>{t("artifacts.list.latest")}</span>
                  <span>{t("artifacts.list.size")}</span>
                  <span>{t("artifacts.list.visibility")}</span>
                  <span />
                </div>
                {items.map((a) => {
                  const sessionTitle = names.session(a.origin.session_key);
                  const projectName = names.project(a.origin.project_id);
                  const missionTitle = names.mission(a.origin.mission_id);
                  return (
                    <div
                      key={a.id}
                      className={styles.row}
                      role="listitem"
                      data-artifact={a.id}
                    >
                      <div className={styles.kindCol}>
                        <KindTag kind={a.kind} entry={a.entry} />
                      </div>
                      <div className={styles.main}>
                        <div className={styles.mtop}>
                          <KindTag kind={a.kind} entry={a.entry} />
                          <span className={styles.meta}>
                            <b>{revLabel(a.revision)}</b>
                            <span className={styles.dot}>
                              {ago(a.updated_at)}
                            </span>
                            <span className={styles.dot}>
                              {formatSize(a.bytes)}
                            </span>
                            {a.files > 1 && (
                              <span className={styles.dot}>
                                {filesLabel(a.files)}
                              </span>
                            )}
                          </span>
                        </div>
                        <Link
                          className={styles.title}
                          to={artifactPath(a.id)}
                          title={a.title}
                        >
                          {a.title}
                        </Link>
                        <p className={styles.why} title={a.why}>
                          {a.why}
                        </p>
                        {a.workflow && (
                          <p className={styles.fromWorkflow} data-testid="artifact-workflow">
                            {rich(
                              t("artifacts.list.fromWorkflow", protect({ title: a.workflow.title })),
                              [
                                (s) => (
                                  <Link to={workflowPath(a.workflow!.id)} title={a.workflow!.title}>
                                    {s}
                                  </Link>
                                ),
                              ],
                            )}
                          </p>
                        )}
                      </div>
                      {a.provenance ? (
                        <div className={styles.prov} data-testid="artifact-copy-provenance">
                          {(() => {
                            const lines = copyProvenance(
                              a.provenance,
                              peerName(a.provenance.peer_id),
                            );
                            return (
                              <>
                                <div className={styles.provTop}>
                                  <span
                                    className={`${styles.ell} ${styles.copyFrom}`}
                                    title={lines.title}
                                  >
                                    {lines.title}
                                  </span>
                                </div>
                                <div className={styles.provSub}>
                                  <span className={styles.ell} title={lines.sub}>
                                    {lines.sub}
                                  </span>
                                </div>
                              </>
                            );
                          })()}
                        </div>
                      ) : (
                      <div className={styles.prov}>
                        <div className={styles.provTop}>
                          <span className={styles.eng}>{a.origin.engine}</span>
                          <span
                            className={styles.ell}
                            title={sessionTitle ?? a.origin.session_key}
                          >
                            {sessionTitle ?? a.origin.session_key}
                          </span>
                        </div>
                        <div className={styles.provSub}>
                          {(projectName ?? a.origin.cwd) && (
                            <>
                              <Folder size={12} aria-hidden="true" />
                              <span className={styles.ell}>
                                {projectName ?? a.origin.cwd}
                              </span>
                            </>
                          )}
                          {a.origin.mission_id && (
                            <>
                              <Crosshair size={12} aria-hidden="true" />
                              <span className={styles.ell}>
                                {missionTitle ?? a.origin.mission_id}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                      )}
                      <div className={styles.num}>
                        {revLabel(a.revision)}
                        <small>{ago(a.updated_at)}</small>
                      </div>
                      <div className={styles.num}>
                        {formatSize(a.bytes)}
                        <small>{filesLabel(a.files)}</small>
                      </div>
                      <div className={styles.visCol}>
                        <span className={styles.visStack}>
                          <VisibilityTag visibility={a.visibility} />
                          <LinkFacts artifact={a} compact />
                        </span>
                      </div>
                      <div className={styles.visM}>
                        <span className={styles.visStack}>
                          <VisibilityTag visibility={a.visibility} />
                          <LinkFacts artifact={a} compact />
                        </span>
                      </div>
                      <div className={styles.acts}>
                        {isApiTunneled() ? (
                          // Through the relay a new tab cannot reach the box (#2508): Open is
                          // the artifact's page, whose preview comes over `/api`.
                          <Link
                            className={styles.rowBtn}
                            to={artifactPath(a.id)}
                            aria-label={t("artifacts.list.openAria", { title: a.title })}
                          >
                            <ExternalLink size={14} aria-hidden="true" />
                            {t("artifacts.open")}
                          </Link>
                        ) : (
                          <a
                            className={styles.rowBtn}
                            href={appUrl(hostedArtifactPath(a.id))}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={t("artifacts.list.openTabAria", { title: a.title })}
                          >
                            <ExternalLink size={14} aria-hidden="true" />
                            {t("artifacts.open")}
                          </a>
                        )}
                        <button
                          type="button"
                          className={styles.rowIcon}
                          aria-label={t("artifacts.list.copyAria", { title: a.title })}
                          title={t("artifacts.list.copyLink")}
                          onClick={() => void copy(a)}
                        >
                          <Copy size={14} aria-hidden="true" />
                        </button>
                        <RowMenu
                          items={rowMenu(a)}
                          title={a.title}
                          sheetTitle={t("artifacts.menu.sheet")}
                          triggerLabel={t("artifacts.list.moreFor", { title: a.title })}
                          triggerIcon={
                            <MoreHorizontal size={16} aria-hidden="true" />
                          }
                          triggerClassName={styles.rowIcon}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {page?.next_cursor && (
              <div className={styles.more}>
                <button
                  type="button"
                  className={styles.ghost}
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore
                    ? t("app.loading")
                    : t("artifacts.list.showMore", { n: String(page.total - items.length) })}
                </button>
              </div>
            )}
          </>
        )}
        <p className={styles.status} role="status">
          {said(t, status)}
        </p>
      </div>
      {confirm && (
        <ConfirmDialog
          tag={
            confirm.kind === "revoke" ? t("artifacts.menu.revoke") : t("artifacts.confirm.deleteTag")
          }
          title={
            confirm.kind === "revoke"
              ? t("artifacts.confirm.revokeTitle", { title: confirm.a.title })
              : t("artifacts.confirm.deleteTitle", { title: confirm.a.title })
          }
          confirmLabel={
            confirm.kind === "revoke" ? t("artifacts.confirm.revoke") : t("artifacts.confirm.delete")
          }
          danger={confirm.kind === "delete"}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void act()}
          returnFocusTo={confirm.returnTo}
          fallbackFocusSelector="[data-testid='artifacts-page'] h1"
        >
          <p className={styles.note}>
            {confirm.kind === "revoke"
              ? t("artifacts.confirm.revokeBody")
              : t("artifacts.confirm.deleteBodyList")}
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
