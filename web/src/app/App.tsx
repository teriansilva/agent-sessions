import { APP_BASENAME } from "../lib/appBase";
import { Menu, PanelLeftClose } from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createBrowserRouter,
  Link,
  Navigate,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { NotificationBell } from "../components/pulse/NotificationBell";
import { ToastHost } from "../components/toasts/ToastHost";
import { AskSidebar, AskToggle } from "../components/ask/AskSidebar";
import { HqTasksMark } from "../components/hq/tasks/HqTasksMark";
import { CallButton } from "../components/call/CallButton";
import { CallLayer } from "../components/call/CallLayer";
import { CallProvider } from "../components/call/CallProvider";
import { callActive, useCall } from "../components/call/callContext";
import {
  AskPanelContext,
  hqPageAtTap,
  requestHqComposerFocus,
  type AskPanel,
} from "../components/ask/askPanel";
import { ListStrip } from "../components/sidebar/ListStrip";
import { SessionList } from "../components/sidebar/SessionList";
import actionButton from "../components/ui/actionButton.module.css";
import { MissionRailSlotProvider } from "../components/pulse/railSlot";
import { setHqListDrawer, useHqList } from "../components/hq/hqListStore";
import { useModalDrawer } from "../components/pulse/useModalDrawer";
import { NewSessionLanding } from "../routes/NewSessionLanding";
import { Onboarding } from "../routes/Onboarding";
import { SessionLimitHost } from "../components/sessions/SessionLimitDialog";
import { whatsNewBundleVersion, whatsNewLabel } from "../whatsnew/due";
import { shownReleases } from "../whatsnew/releases";
import { useWhatsNew } from "../whatsnew/useWhatsNew";
import { WhatsNewCtx } from "../whatsnew/WhatsNewContext";
import { WhatsNewDialog } from "../whatsnew/WhatsNewDialog";
import { SessionView } from "../routes/SessionView";
import { PopoutSession } from "../routes/PopoutSession";
import { RemoteSessionView } from "../components/federation/RemoteSessionView";
import { REMOTE_ROUTE } from "../lib/federation";
import { ButtonGlitch } from "../components/hud/ButtonGlitch";
import { Atmosphere } from "../components/hud/Atmosphere";
import { AccentProvider } from "../theme/AccentProvider";
import { TermFontProvider } from "../theme/TermFontProvider";
import { TermSchemeProvider } from "../theme/TermSchemeProvider";
import { ApiLookProvider } from "../theme/ApiLookProvider";
import { TermSizeProvider } from "../theme/TermSizeProvider";
import { ThemeProvider } from "../theme/ThemeProvider";
import { LanguageProvider } from "../lib/i18n/LanguageProvider";
import { retryIncompleteLanguage } from "../lib/i18n/runtime";
import { MotionProvider } from "../theme/MotionProvider";
import { useIsMobile } from "../lib/useIsMobile";
import { SectionStateContext } from "./sectionState";
import { api } from "../lib/api";
import "./App.css";
import { useConfig, useConfigRefresh } from "./config";
import { ConfigProvider } from "./ConfigContext";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary";
import { lazyWithReload } from "./lazyWithReload";
import { useAppVersion } from "./useAppVersion";
import { isCustom, useBrand } from "./brand";
import { BrandFromConfig } from "./BrandFromConfig";
import { OverviewPrefsProvider } from "./OverviewPrefsContext";
import { DashboardRetentionProvider } from "./DashboardRetentionContext";
import { OverviewSessionsProvider } from "./OverviewSessionsContext";
import { SessionsProvider } from "./SessionsContext";
import { ScreenProvider } from "./ScreenContext";
import { WorkspaceProvider } from "./WorkspaceContext";
import { EntryLinks } from "../components/links/EntryLinks";
import { EngineRosterProvider } from "./EngineRosterProvider";
import { useSessionsStore } from "./sessionsStore";
import {
  clampW,
  DEFAULT_W,
  maxSidebarW,
  MIN_W,
  railW,
  readStoredW,
  WIDTH_KEY,
  WIDTH_STEP,
} from "./sidebarWidth";
import {
  ASK_PATH,
  HOME_PATH,
  HQ_DISPATCHES_PATH,
  HQ_PATH,
  isHqPath,
  NEW_SESSION_PATH,
  SESSIONS_PATH,
  AUTOMATION_NEW_PATH,
  AUTOMATIONS_PATH,
  LEGACY_CHECKLISTS_PATH,
  DASHBOARD_PATH,
  LEGACY_MISSION_PATH,
  MISSION_NEW_PATH,
  MISSION_PATH,
  NEW_PROJECT_PATH,
  PROJECTS_PATH,
  PLAYBOOKS_PATH,
  GALLERY_PATH,
  GALLERY_PLAYBOOKS_PATH,
  GALLERY_SKILLS_PATH,
  SKILLS_PATH,
  PLAYBOOK_NEW_PATH,
  SPECIALISTS_PATH,
  MISSION_PLANS_PATH,
  TEMPLATES_PATH,
  VARIABLES_PATH,
  MCP_PATH,
  MCP_NEW_PATH,
  MCP_SERVER_ROUTE,
  MCP_SIGN_IN_RETURN_PATH,
  MCP_SERVER_UPDATE_ROUTE,
  WEBHOOKS_PATH,
  WORKFLOWS_PATH,
  WORKFLOW_ROUTE,
  WORKFLOW_SETUP_ROUTE,
  WEBHOOK_NEW_PATH,
  ACTIONS_PATH,
  WEBHOOK_ROUTE,
  MEMORY_PATH,
  ARTIFACTS_PATH,
  ARTIFACT_ROUTE,
  ARTIFACT_REPOS_PATH,
  ARTIFACT_REPO_ROUTE,
  PEER_REPO_ROUTE,
  PEER_REPO_ITEM_ROUTE,
  ROOMS_PATH,
  ROOM_ROUTE,
  PEER_ROOM_ROUTE,
  NIGHTJAR_GALLERY_PATH,
  POPOUT_PATH,
} from "../lib/routes";
import { SETTINGS_PATH } from "../routes/settingsTabs";
import { BrandLockup, BrandMark, BrandWordmark } from "../components/brand/Brand";
import { useBrandWizardGate } from "../components/brand/brandWizardGate";
import { MakeItYoursCtx } from "../components/brand/MakeItYoursContext";
import { DesktopRelay } from "../components/shell/DesktopRelay";
import { OperatorMenu } from "../components/shell/OperatorMenu";
import { onShowRoomSessions } from "../lib/showRoomSessions";
import { useOperatorAvatarSrc } from "../lib/operatorAvatar";
import { RelayChip } from "../components/shell/RelayChip";
import { FooterTelemetry } from "../components/shell/FooterTelemetry";
import { BootSequence } from "../components/shell/BootSequence";
import { useBoot } from "../components/shell/useBoot";
import { Loader } from "../components/hud/Loader";
import shellStates from "./ShellStates.module.css";
import { SectionNav } from "../components/shell/SectionNav";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";
import {
  activeSection,
  activeSubsection,
} from "../components/shell/sections";

// Lazy so @xyflow/react stays out of the main bundle until the overview is opened (#139).
// Wrapped in lazyWithReload so a stale chunk after a deploy self-heals (#160).
const Overview = lazyWithReload(() => import("../routes/Overview"), "overview");
// SETTINGS — lazy since #2614: its English catalogs ship in its chunk, not the entry.
const Settings = lazyWithReload(
  () => import("../routes/Settings").then((m) => ({ default: m.Settings })),
  "settings",
);
const HqPage = lazyWithReload(() => import("../components/hq/HqPage"), "hq-page");
const NightjarGallery = lazyWithReload(() => import("../routes/NightjarGallery"), "nightjar-gallery");
// White-label only (#2636): loaded when "Make it yours" is due or replayed, never on a stock install.
const BrandWizard = lazyWithReload(() => import("../components/brand/BrandWizard"), "brand-wizard");
// Pulse — the AI-curated recent-work overview (#441 Phase 5). Lazy like Overview so its
// page code stays out of the main bundle until opened.
const MissionControl = lazyWithReload(() => import("../routes/Pulse"), "pulse");
// TEMPLATES — the instruction-template gallery + editor (#905). Lazy like the others.
const Templates = lazyWithReload(
  () => import("../routes/Templates"),
  "templates",
);
// MISSIONS → AUTOMATIONS (#1201): the list, one automation's run history, and its editor.
const Automations = lazyWithReload(
  () => import("../routes/Automations"),
  "automations",
);
const AutomationRuns = lazyWithReload(
  () => import("../routes/AutomationRuns"),
  "automation-runs",
);
const AutomationFlow = lazyWithReload(
  () => import("../routes/AutomationFlow"),
  "automation-flow",
);
const AutomationEditor = lazyWithReload(
  () => import("../routes/AutomationEditor"),
  "automation-editor",
);
const TemplateEditor = lazyWithReload(
  () => import("../routes/TemplateEditor"),
  "template-editor",
);
// ASK — `find` / `history` over past work, its own section since #1058. Lazy like the others.
const Dashboard = lazyWithReload(
  () => import("../routes/Dashboard"),
  "dashboard",
);
const PlaybookEditor = lazyWithReload(() => import("../routes/PlaybookEditor"), "playbook-editor");
const ContentGallery = lazyWithReload(() => import("../routes/ContentGallery"), "content-gallery");
const LegacyGalleryRedirect = lazyWithReload(
  () => import("../routes/LegacyGalleryRedirect"),
  "legacy-gallery-redirect",
);
const SkillsLibrary = lazyWithReload(() => import("../routes/SkillsLibrary"), "skills-library");
const Variables = lazyWithReload(() => import("../routes/Variables"), "variables");
const Memory = lazyWithReload(() => import("../routes/Memory"), "memory");
const McpServers = lazyWithReload(() => import("../routes/McpServers"), "mcp-servers");
const McpWizard = lazyWithReload(() => import("../routes/McpWizard"), "mcp-wizard");
const McpSignInReturn = lazyWithReload(() => import("../routes/McpSignInReturn"), "mcp-sign-in-return");
const McpServer = lazyWithReload(() => import("../routes/McpServer"), "mcp-server");
const McpUpdate = lazyWithReload(() => import("../routes/McpUpdate"), "mcp-update");
const Webhooks = lazyWithReload(() => import("../routes/Webhooks"), "webhooks");
// WORKFLOWS (#2604): the list, a definition's setup form, one installed workflow.
const Workflows = lazyWithReload(() => import("../routes/Workflows"), "workflows");
const WorkflowSetup = lazyWithReload(() => import("../routes/WorkflowSetup"), "workflow-setup");
const WorkflowDetail = lazyWithReload(() => import("../routes/WorkflowDetail"), "workflow-detail");
const Actions = lazyWithReload(() => import("../routes/Actions"), "actions");
const WebhookNew = lazyWithReload(() => import("../routes/WebhookNew"), "webhook-new");
const WebhookDetail = lazyWithReload(() => import("../routes/WebhookDetail"), "webhook-detail");
const Artifacts = lazyWithReload(() => import("../routes/Artifacts"), "artifacts");
const ArtifactDetail = lazyWithReload(() => import("../routes/ArtifactDetail"), "artifact-detail");
const Rooms = lazyWithReload(() => import("../routes/Rooms"), "rooms");
const RoomView = lazyWithReload(() => import("../routes/Room"), "room");
const PeerRoom = lazyWithReload(() => import("../routes/PeerRoom"), "peer-room");
const ArtifactRepos = lazyWithReload(() => import("../routes/ArtifactRepos"), "artifact-repos");
const ArtifactRepo = lazyWithReload(() => import("../routes/ArtifactRepo"), "artifact-repo");
const PeerArtifactRepo = lazyWithReload(
  () => import("../routes/PeerArtifactRepo"),
  "peer-artifact-repo",
);
// One item of a peer's repository, opened from a link its host copied (#2709).
const PeerArtifactRepoItem = lazyWithReload(
  () => import("../routes/PeerArtifactRepoItem"),
  "peer-artifact-repo-item",
);
const Playbooks = lazyWithReload(() => import("../routes/Playbooks"), "playbooks");
// LIBRARY → SPECIALISTS (#1693): the pool HQ staffs missions from.
const Specialists = lazyWithReload(() => import("../routes/Specialists"), "specialists");
// LIBRARY → MISSION PLANS (#1924, #1613 P7a): reusable, slot-only, inert plans.
const MissionPlans = lazyWithReload(() => import("../routes/MissionPlans"), "mission-plans");
// HQ → PROJECTS (#2143): the index and one project's page. Lazy like the others.
const ProjectsIndex = lazyWithReload(() => import("../routes/projects/ProjectsIndex"), "projects-index");
const ProjectPage = lazyWithReload(() => import("../routes/projects/ProjectPage"), "project-page");
// The New project wizard (#1187). Lazy like the others.
const NewProject = lazyWithReload(
  () => import("../routes/NewProject"),
  "new-project",
);

const AgentSetup = lazyWithReload(() => import("../routes/AgentSetup"), "agent-setup");

const COLLAPSE_KEY = "tr-sidebar-collapsed";
// Retired key for the old sidebar List ⇄ Map toggle (#139). The sidebar is now list-only and
// `/overview` is the canonical map (#424 Phase 1); we clear any stale value once on mount.
const LEGACY_VIEW_KEY = "tr-sidebar-view";

/** App shell — tactical-HUD framework (#211 redux). Three grid rows: a full-width command
 *  TOPBAR (brand + SYS/MISSION telemetry + overview/settings actions, on a phone also the
 *  drawer's button), a floating-panel DECK (a session-list sidebar panel + the routed
 *  main/terminal panel — both framed with margins so they float on the NIGHTJAR atmosphere,
 *  #1531), and a full-width CLASSIFICATION footer. The list button drives
 *  whichever surface the viewport exposes:
 *  - Desktop (>800px): the sidebar column carries its own button, as HQ's list does; closed, it
 *    leaves a 60px strip that opens it (persisted in localStorage).
 *  - Mobile (≤800px): the sidebar is an off-canvas drawer the top bar's button opens, and the
 *    topbar's overview/settings actions collapse into the drawer. The drawer auto-closes after
 *    navigating.
 *  Settings (#1129) is the one route that renders WITHOUT the sidebar at every width — it is a
 *  utility surface, not a work section (#1058) — and its toggle stands down with the surface.
 *  The session lives in the URL (/s/:engine/:id); "/" is the new-session landing. */
function Layout() {
  const brand = useBrand();
  const hasLockup = isCustom(brand) && !!(brand.urls.lockup_dark || brand.urls.lockup_light);
  const t = useT();
  const [navOpen, setNavOpen] = useState(false);
  const call = useCall();
  // Footer version surface (#661): the running version + the tap-to-reload update chip.
  const version = useAppVersion();
  // The boot sequence (#1531): once per visit, Full motion only; the panels power on under it.
  const booting = useBoot();
  // Desktop collapse, persisted. Mobile uses navOpen (off-canvas) and ignores this.
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem(COLLAPSE_KEY) === "1",
  );
  // Which surface the header toggle drives — so the mobile hamburger never mutates the
  // persisted desktop-collapse flag (and vice versa). Tracks the ≤800px breakpoint, which
  // now has exactly one owner (`useIsMobile`) shared with the map's window workspace (#208).
  const isMobile = useIsMobile();
  const location = useLocation();
  /** THE ASK SIDEBAR (#1294): open on every route from the icon beside the bell. Owned here, above
   *  `<Routes>`, so the conversation inside it outlives navigation (`AskSidebar`). */
  const [askOpen, setAskOpen] = useState(false);
  const askTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openAsk = useCallback(() => setAskOpen(true), []);
  const closeAsk = useCallback(() => setAskOpen(false), []);
  // #1776: on HQ's page the panel never opens beside it — one console per conversation. The
  // corner icon takes the operator to the page's own composer instead.
  const onHqPage = isHqPath(location.pathname);
  const hqListDrawer = useHqList().drawer;
  // Arriving on the page closes the panel (state adjusted while rendering, not in an effect).
  if (onHqPage && askOpen) setAskOpen(false);
  const toggleAsk = useCallback(() => {
    // The URL at the moment of the tap, not only the last render's: a tap landing between a
    // redirect to the page and the shell's re-render must not open the panel beside it.
    if (hqPageAtTap(onHqPage)) {
      requestHqComposerFocus();
      return;
    }
    setAskOpen((o) => !o);
  }, [onHqPage]);
  const askPanel = useMemo<AskPanel>(
    () => ({
      open: askOpen,
      openAsk,
      close: closeAsk,
      toggle: toggleAsk,
      triggerRef: askTriggerRef,
    }),
    [askOpen, openAsk, closeAsk, toggleAsk],
  );
  /** THE RIGHT-HAND RAIL (#2611): up while HQ's panel or the call's panel is on screen — the
   *  call takes HQ's place, and both dock into the same reserved column. A minimised call shows
   *  the on-call BAR instead, which is a row of the shell and holds no rail.
   *
   *  Desktop only. A phone's panel is the modal drawer it always was — there is no column to
   *  reserve — and the rail must not clamp the session list's persisted width from there. */
  const callPanelUp = call.snap.phase !== "idle" && !(call.minimized && callActive(call.snap));
  const railUp = !isMobile && (askOpen || callPanelUp);
  const [sectionMemory] = useState(() => new Map<string, unknown>());
  const routePath = location.pathname + location.search;
  const isSessionPath =
    location.pathname === SESSIONS_PATH || location.pathname.startsWith("/s/");
  const [lastSessionPath, setLastSessionPath] = useState(
    isSessionPath ? routePath : SESSIONS_PATH,
  );
  if (isSessionPath && lastSessionPath !== routePath)
    setLastSessionPath(routePath);
  const config = useConfig();
  // The operator tile shows the avatar (#1931) — the same shared object URL the chat plates use.
  const operatorAvatarSrc = useOperatorAvatarSrc(config?.avatar);
  // First-run onboarding (#463): show the setup wizard once the password gate has cleared and
  // the install isn't already onboarded. `setupDismissed` hides it immediately on finish/skip
  // (no config refetch needed); the topbar Help entry re-opens the slideshow tour (`tourOpen`).
  const [tourOpen, setTourOpen] = useState(false);
  // "More to set up" (#2624): the setup steps that left the wizard, from the operator menu.
  const [moreSetupOpen, setMoreSetupOpen] = useState(false);
  // Re-run the full setup wizard on demand (#675) — from the Help → tour overlay.
  const [wizardReplay, setWizardReplay] = useState(false);
  const [setupDismissed, setSetupDismissed] = useState(false);
  const showSetup =
    config?.onboarded === false &&
    !config?.must_change_password &&
    !setupDismissed;
  // Close the mobile drawer whenever the route changes (e.g. a row was tapped).
  // "Show its sessions" in a room is the exception: it leaves the room FOR the list.
  const listWanted = useRef(false);
  useEffect(
    () =>
      onShowRoomSessions(() => {
        listWanted.current = true;
        setCollapsed(false);
      }),
    [],
  );
  useEffect(() => {
    // The desktop ignores `navOpen`, so this needs no width of its own.
    setNavOpen(listWanted.current);
    listWanted.current = false;
  }, [location.pathname]);

  // Same-route nav targets — New session (Link to={SESSIONS_PATH}), the already-active session row, and
  // Overview/Settings when you're already there — don't change location.pathname, so the
  // route-change effect above never fires and the off-canvas drawer would stay open (#283).
  // The sidebar links/rows call this directly on tap. It touches ONLY navOpen, never the
  // persisted desktop `collapsed` flag, so it's a harmless no-op on desktop.
  const closeMobileDrawer = useCallback(() => setNavOpen(false), []);

  useEffect(() => {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  }, [collapsed]);

  // Desktop sidebar width (#507), persisted device-local. Seeded from storage (clamped).
  const [sidebarW, setSidebarW] = useState(readStoredW);
  useEffect(() => {
    localStorage.setItem(WIDTH_KEY, String(sidebarW));
  }, [sidebarW]);
  // The viewport, which the HQ rail's width is a pure function of (#2611) — so a resize that
  // leaves the clamped sidebar width alone still re-measures the rail.
  const [vw, setVw] = useState(() => window.innerWidth);
  // Re-clamp against the viewport on resize so a width saved on a wide monitor can't crowd the
  // pane after moving to a narrow window.
  useEffect(() => {
    const onResize = () => {
      setVw(window.innerWidth);
      setSidebarW((w) => clampW(w));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  // While the rail is up the session list yields to keep the pane at its floor (#2611) — clamped
  // as the render settles (the same adjust-while-rendering the route state above uses), so the
  // drag handle's `--sidebar-w` and the drag's own start width are always the value on screen.
  const shownSidebarW = clampW(sidebarW, railUp);
  if (shownSidebarW !== sidebarW) setSidebarW(shownSidebarW);
  // The rail's width is ONE number: the panel's own width and the shell's reservation for it.
  const railPx = railW(vw, shownSidebarW);
  useEffect(() => {
    // On the document, not `.app`: HQ's panel is portalled to <body> and has to read the same
    // token the reservation uses, or the two drift apart (#2611).
    document.documentElement.style.setProperty("--hq-rail-w", `${railPx}px`);
  }, [railPx]);

  // Drag-to-resize: pointer-capture so the gesture owns the cursor and a fast drag can't slip
  // off the thin handle. `resizing` flips a class that suppresses text selection + stray
  // pointer events on the panels while dragging.
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startW: shownSidebarW };
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(true);
  };
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    setSidebarW(clampW(d.startW + (e.clientX - d.startX), railUp));
  };
  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
    setResizing(false);
  };
  // Keyboard a11y for the separator: arrows nudge, Home/End jump to the clamp ends.
  const onResizeKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSidebarW((w) => clampW(w - WIDTH_STEP, railUp));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setSidebarW((w) => clampW(w + WIDTH_STEP, railUp));
    } else if (e.key === "Home") {
      e.preventDefault();
      setSidebarW(MIN_W);
    } else if (e.key === "End") {
      e.preventDefault();
      setSidebarW(maxSidebarW(railUp));
    }
  };

  // One-time cleanup of the retired sidebar List ⇄ Map toggle pref (#424 Phase 1). The sidebar
  // is list-only now; `/overview` is the canonical map.
  useEffect(() => {
    localStorage.removeItem(LEGACY_VIEW_KEY);
  }, []);

  // The list button drives ONLY the current surface: the mobile drawer (≤800px) or the
  // desktop collapse (>800px). This stops the mobile hamburger from mutating/persisting
  // the desktop-collapse flag (Hermes #128).
  const toggle = () => {
    if (isMobile) {
      // On a phone the call panel covers the page (above the shell's own stacking context), so
      // opening the navigation folds a live call into its on-call bar — the call goes on — and
      // closes an ended call's panel: the drawer is never opened UNDER the call (#1640).
      if (!navOpen) {
        if (callActive(call.snap)) call.setMinimized(true);
        else if (call.snap.phase !== "idle") call.dismiss();
      }
      setNavOpen((o) => !o);
    } else {
      refocusToggle.current = true;
      setCollapsed((c) => !c);
    }
  };
  // On a desktop the button that closes the list and the one that opens it are two elements (the
  // list's head, the strip), and pressing one removes it: keyboard focus moves to the other.
  const refocusToggle = useRef(false);
  const deskToggleRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!refocusToggle.current) return;
    refocusToggle.current = false;
    deskToggleRef.current?.focus();
  }, [collapsed]);
  // "Open" state of whichever surface the toggle controls (for the icon + aria-expanded).
  const surfaceOpen = isMobile ? navOpen : !collapsed;

  /** On the mission route the sidebar lists MISSIONS, not sessions (#935).
   *
   *  The operator had two vertical lists side by side — this one and the console's own rail —
   *  spending 620px of a desktop on lists about different things. The console still owns the
   *  mission list and portals its existing rail into the slot below; the shell only supplies the
   *  space and the surrounding chrome.
   *
   *  **At every width, since #940.** It used to be desktop-only: the shell's off-canvas drawer had
   *  a backdrop and nothing else, while the console's own `MissionDrawer` was a real modal, so
   *  offering the slot on a phone would have traded a layout fix for a lost focus trap. The drawer
   *  now carries the contract itself (see `useModalDrawer` below), which is what makes the phone
   *  safe to include — and the operator's report was precisely about the phone: two hamburgers on
   *  one screen, one opening sessions and one opening missions. */
  // `/pulse` is the pre-#948 path, still live as a redirect; counting it here keeps the sidebar
  // from flashing the session list for the one render before the redirect lands.
  // Automations sat here too (#1201) until the operator removed the Missions rail from them: they
  // are Library pages now, with no sidebar (see `noSidebar`).
  const missionRoute =
    location.pathname === MISSION_PATH || location.pathname === LEGACY_MISSION_PATH;
  const railInSidebar = missionRoute;
  const listToggleLabel = railInSidebar
    ? surfaceOpen
      ? t("app.nav.collapseMissions")
      : t("app.nav.openMissions")
    : surfaceOpen
      ? t("app.nav.collapseSessions")
      : t("app.nav.openSessions");
  /** SETTINGS RENDERS WITHOUT THE SESSION SIDEBAR (#1129), at every width. Settings is a
   *  utility surface, not a work section (#1058) — the shell carries no session list there in
   *  either of its two viewport forms: not the docked column, not the off-canvas drawer (the
   *  toggle stands down with the surface, so a dead control can't silently mutate the
   *  persisted desktop collapse pref from a route with no sidebar).
   *
   *  The aside STAYS MOUNTED — `.app.noSidebar` only hides it, the identical DOM state a
   *  desktop-collapsed sidebar already produces — because `SessionList` renders outside
   *  `<Routes>` on purpose (#1007's continuity contract): the list's rows, cursor and 15 s
   *  poll survive a Settings visit, and returning to a session restores them with no remount
   *  fetch. Pinned red-vs-green by `e2e/settings-no-sidebar.spec.ts`. */
  const settingsRoute =
    location.pathname === SETTINGS_PATH ||
    location.pathname.startsWith(`${SETTINGS_PATH}/`);
  /** The New project wizard renders without the session sidebar too (#1187, operator): it is a
   *  focused flow reached from New session, the dashboard and HQ → Projects, and a session
   *  list beside it is noise. So do Dashboard (with Ask's page under it) and Templates (#1233,
   *  operator): neither acts on the list, and the column only took width from the page. Same
   *  mechanism as Settings — hidden, never unmounted, so returning to Sessions is instant. */
  const noSidebar =
    settingsRoute ||
    // HQ's page (#1776) carries its own conversation list; the session list only took its width.
    onHqPage ||
    // HQ → Projects (#2143) and the wizard under it: admin pages, no session list beside them.
    location.pathname === PROJECTS_PATH ||
    location.pathname.startsWith(`${PROJECTS_PATH}/`) ||
    location.pathname === DASHBOARD_PATH ||
    location.pathname === PLAYBOOKS_PATH ||
    location.pathname.startsWith(`${PLAYBOOKS_PATH}/`) ||
    location.pathname === SPECIALISTS_PATH ||
    location.pathname.startsWith(`${SPECIALISTS_PATH}/`) ||
    location.pathname === MISSION_PLANS_PATH ||
    location.pathname.startsWith(`${MISSION_PLANS_PATH}/`) ||
    location.pathname === GALLERY_PLAYBOOKS_PATH ||
    location.pathname.startsWith(`${GALLERY_PLAYBOOKS_PATH}/`) ||
    location.pathname === VARIABLES_PATH ||
    location.pathname === MCP_PATH ||
    location.pathname.startsWith(`${MCP_PATH}/`) ||
    location.pathname === MEMORY_PATH ||
    location.pathname === ARTIFACTS_PATH ||
    location.pathname.startsWith(`${ARTIFACTS_PATH}/`) ||
    location.pathname === TEMPLATES_PATH ||
    location.pathname.startsWith(`${TEMPLATES_PATH}/`) ||
    // Skills and Automations (operator, 2026-11-19): the Library has no sidebar. Skills showed the
    // session list and Automations the mission rail; neither acts on it.
    location.pathname === SKILLS_PATH ||
    location.pathname.startsWith(`${SKILLS_PATH}/`) ||
    location.pathname === GALLERY_SKILLS_PATH ||
    location.pathname.startsWith(`${GALLERY_SKILLS_PATH}/`) ||
    location.pathname === AUTOMATIONS_PATH ||
    location.pathname.startsWith(`${AUTOMATIONS_PATH}/`) ||
    location.pathname === WEBHOOKS_PATH ||
    location.pathname.startsWith(`${WEBHOOKS_PATH}/`) ||
    location.pathname === ACTIONS_PATH ||
    location.pathname === WORKFLOWS_PATH ||
    location.pathname.startsWith(`${WORKFLOWS_PATH}/`) ||
    // Rooms (#2527): a room has its own members panel; the session list only took its width.
    location.pathname === ROOMS_PATH ||
    location.pathname.startsWith(`${ROOMS_PATH}/`);
  /** Which of the five work sections the current route belongs to, `null` on Settings (#1058).
   *  One derivation, read by the top bar's nav and the drawer's copy of it. */
  const section = activeSection(location.pathname);
  /** And which sub-menu entry, where the section has one — the map under Sessions (#1069). */
  const subsection = activeSubsection(location.pathname);
  /** Published to the console through context. A ref callback, not an effect: it fires on
   *  commit with the element (and with `null` on unmount), which is exactly the lifetime the
   *  portal needs and avoids setting state from inside an effect. */
  const [railSlotEl, setRailSlotEl] = useState<HTMLElement | null>(null);
  /** The head-row slot beside it (#948 P2): where the rail's counts render. */
  const [railHeadEl, setRailHeadEl] = useState<HTMLElement | null>(null);
  /** And the footer slot (#948 §1): where the rail's mission and held-session telemetry render. */
  const [railFootEl, setRailFootEl] = useState<HTMLElement | null>(null);

  /** THE MOBILE DRAWER IS A MODAL, and it owes the whole contract (#940).
   *
   *  It had a backdrop and nothing else — no `role="dialog"`, no `aria-modal`, no focus moved in
   *  or restored, no Tab containment, no Esc. That was tolerable while it was only a session list;
   *  it stopped being tolerable when the mission rail moved into it, because the surface a
   *  keyboard or screen-reader operator navigates missions with cannot be one they can Tab
   *  straight out of into a page that is visually covered.
   *
   *  `useModalDrawer` is the same hook `NotificationBell` and `MissionDrawer` use — reused, not
   *  re-implemented, because a focus trap is exactly the thing that rots when copied.
   *
   *  **It cannot be attached unchanged.** Its default isolates the background by making `#root`
   *  inert, which is right for a panel portalled out of the root — and the shell's `<aside>` is
   *  not: it is a grid track of `.app`, inside that root. So this names the regions to isolate
   *  instead. The header and the routed pane are the whole interactive background; the sidebar and
   *  its backdrop deliberately are not among them.
   *
   *  Desktop gets NONE of this. There the sidebar is a docked column, not a dialog — `aria-modal`
   *  on it would tell a screen reader the rest of the page does not exist. */
  const asideRef = useRef<HTMLElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  // The sector fade (#1531, docs/design.md v2 §8 "Route change"): a 160 ms fade of the pane on a
  // route change, by restarting a CSS animation on the SAME element — nothing remounts (a remount
  // would close a live session's socket). Session routes are skipped: the terminal is a work
  // surface and never gets decorative motion. The animation is a no-op outside Full (motion.css).
  const sectorPath = location.pathname;
  useEffect(() => {
    const el = mainRef.current;
    if (!el || sectorPath.startsWith("/s/")) return;
    el.classList.remove("sector-in");
    void el.offsetWidth; // restart the animation
    el.classList.add("sector-in");
    const t = setTimeout(() => el.classList.remove("sector-in"), 400);
    return () => clearTimeout(t);
  }, [sectorPath]);
  const backdropRef = useRef<HTMLButtonElement | null>(null);
  const navToggleRef = useRef<HTMLButtonElement | null>(null);
  const drawerIsModal = isMobile && navOpen;
  /** A PARKED DRAWER IS NOT A REACHABLE ONE (#940 review 2).
   *
   *  The shell's `<aside>` is always mounted and merely translated out of the viewport when
   *  closed — unlike the console's old `MissionDrawer`, which was unmounted. Translation hides it
   *  from the eye and from nothing else: at 412px, tabbing from the header toggle put focus on a
   *  mission row whose right edge sat at −2px, off-screen, with no dialog open. The operator gets
   *  no visible focus and can drive mission selection without ever revealing the control.
   *
   *  `inert` is the whole fix, and it is the right one rather than `tabindex="-1"` sweeps or
   *  `aria-hidden`: it removes the subtree from the tab order AND from the accessibility tree AND
   *  from pointer events, in one attribute the browser owns. Desktop is untouched — a docked
   *  column is reachable by definition, which is why this is gated on `isMobile` and not on
   *  `surfaceOpen`. */
  const drawerIsParked = isMobile && !navOpen;
  const inertRegions = useMemo(() => [headerRef, mainRef], []);
  const insideRegions = useMemo(() => [backdropRef], []);
  useModalDrawer({
    active: drawerIsModal,
    panelRef: asideRef,
    // The panel itself, not a control inside it: the drawer shows no close button, so focus lands
    // on the dialog and a screen reader announces its name. Escape, the scrim and the visually
    // hidden in-dialog Close close it.
    initialFocusRef: asideRef,
    triggerRef: navToggleRef,
    onClose: closeMobileDrawer,
    insideRefs: insideRegions,
    inertRefs: inertRegions,
  });

  /** Handed to the console with the slot. Closing is only meaningful while the sidebar IS the
   *  drawer — on a docked column there is nothing to dismiss, and closing `navOpen` there would
   *  be a no-op anyway, but saying so here keeps the console from having to know which it is. */
  const dismissRail = useCallback(() => {
    if (isMobile) setNavOpen(false);
  }, [isMobile]);
  const railSlot = useMemo(
    () => ({ el: railSlotEl, headEl: railHeadEl, footEl: railFootEl, dismiss: dismissRail }),
    [railSlotEl, dismissRail, railHeadEl, railFootEl],
  );

  // Sidebar footer counts (#211, redefined in #1085): LIVE is an agent process running
  // (thinking, waiting on you, or printing — watched or not), over the sidebar's whole FILTERED
  // list. The bottom bar no longer carries a host-wide count: it disagreed with the dashboard's
  // scoped one, which counts only sessions the list can show.
  const { counts } = useSessionsStore();

  // Session-list order toggle in the sidebar header (#548) — same server-synced pref as the
  // Settings → Appearance radio (#506). `orderPending` is the optimistic flip; it reconciles
  // away once the refreshed config echoes the value back, and a failed save clears it so the
  // control snaps back to the server truth (no drift between the two surfaces).
  const refreshConfig = useConfigRefresh();

  // What's new (#971): a once-per-operator slideshow for the newest release in releases.ts.
  // `useWhatsNew` decides when it opens and keeps an open one open until the operator closes it.
  const navigate = useNavigate();
  const persistWhatsNew = useCallback(
    (shown: string) => {
      // Durable only when the server says so: a failed write leaves just this tab's flag.
      api.dismissWhatsNew(shown).then(refreshConfig, () => {
        /* not acknowledged — the next load decides again */
      });
    },
    [refreshConfig],
  );
  // "Make it yours" (#2636): once on a white-label install, after any setup, replayable.
  const brandWizard = useBrandWizardGate({
    config,
    setupOpen: showSetup || wizardReplay,
    setupClosedHere: setupDismissed,
    refreshConfig,
  });
  // A renamed deck shows none of BattleLab's release notes (#2551 W1, `shownReleases`).
  const releases = shownReleases(brand.attribution.based_on);
  const whatsNew = useWhatsNew({
    config,
    releases,
    wizardOpen: showSetup || wizardReplay || tourOpen || moreSetupOpen || brandWizard.open,
    bundle: whatsNewBundleVersion(version.current),
    server: version.server,
    updateReady: version.updateReady,
    persist: persistWhatsNew,
  });
  // The Help menu's What's new item (#987): absent when no release notes are bundled.
  const helpWhatsNew = whatsNewLabel(releases);
  const cfgOrder = config?.session_list_order ?? "recent_activity";
  const [orderPending, setOrderPending] = useState<string | null>(null);
  if (orderPending && orderPending === cfgOrder) setOrderPending(null);
  const listOrder = orderPending ?? cfgOrder;
  const chooseOrder = (mode: string) => {
    if (mode === listOrder) return;
    setOrderPending(mode);
    api
      .setPrefs({ session_list_order: mode })
      // The config refetch is what re-sorts the list: useSessionsList watches the pref (#548).
      .then(() => refreshConfig())
      .catch(() => setOrderPending(null));
  };

  const cls = [
    "app",
    navOpen ? "navOpen" : "",
    collapsed ? "collapsed" : "",
    resizing ? "resizing" : "",
    noSidebar ? "noSidebar" : "",
    railUp ? "hqRail" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <SectionStateContext.Provider value={sectionMemory}>
      <AskPanelContext.Provider value={askPanel}>
      <WhatsNewCtx.Provider value={whatsNew.open}>
      <MakeItYoursCtx.Provider value={brand.edition === "whitelabel" ? brandWizard.replay : null}>
      <ButtonGlitch />
      <BootSequence
        on={booting}
        host={config?.hostname ?? null}
        operator={config?.username ?? null}
        version={version.displayVersion}
      />
      <div
        className={booting ? `${cls} booting` : cls}
        style={{ "--sidebar-w": `${shownSidebarW}px` } as React.CSSProperties}
      >
        {/* The atmosphere lives INSIDE .app so it's within the panels' backdrop scope: .app is a
          backdrop-root (overflow:hidden + stacking context), so a layer outside it can't be
          blurred by the panels' backdrop-filter. Inside, the frosted chrome blurs it. (#211, #1531) */}
        <Atmosphere />
        <header className="hud-topbar" ref={headerRef}>
          {/* THE BRAND KIT'S LOGO (#1589, the one source is web/src/brand via components/brand, #1590):
              the Chevron Plate mark (themed: the kit's dark plate on light) and the outlined
              wordmark — never recoloured, rounded or stretched. The name is text for assistive
              tech; the images are decoration. A phone keeps the mark alone: the sections, HQ, the
              bell and the operator tile need the width (#1058).
              It IS the link home at every width (#2756, operator 2026-12-18): HQ's page since #2850.
              A custom brand with its own lockup shows that lockup where the mark and wordmark
              go (it already holds its mark), and its mark alone wherever the wordmark is hidden
              (#2551, operator 2026-12-23). */}
          <Link
            className="hud-brand"
            data-lockup={hasLockup ? "" : undefined}
            to={HOME_PATH}
            title={t("shell.nav.home")}
            data-testid="brand-home"
            onClick={closeMobileDrawer}
          >
            <span className="sr-only">{t("app.nav.brandHome", { product: brand.name, section: t("shell.nav.home") })}</span>
            <BrandMark size={28} themed className="brand-mark" />
            <span className="wm" aria-hidden="true">
              {hasLockup ? <BrandLockup height={28} /> : <BrandWordmark height={13} />}
            </span>
          </Link>
          {/* A PHONE's list button, after the logo, opening the drawer. On a desktop the list carries
              its own (in its head, or on the strip it closes to), as HQ's does (operator,
              2026-12-30). None on Settings (#1129): the surface it drives does not exist there. */}
          {!noSidebar && isMobile && (
            <button
              type="button"
              className="navToggle nj-plate"
              ref={navToggleRef}
              aria-label={listToggleLabel}
              aria-expanded={surfaceOpen}
              onClick={toggle}
            >
              {surfaceOpen ? <PanelLeftClose size={18} /> : <Menu size={18} />}
            </button>
          )}
          {/* HQ's page carries its own list (#2850): on a phone it is a drawer the page draws, and
              this is its button, in the slot the session list's uses. */}
          {onHqPage && isMobile && !location.pathname.startsWith(HQ_DISPATCHES_PATH) ? (
            <button
              type="button"
              className="navToggle nj-plate"
              data-hq-list-toggle=""
              data-testid="hq-list-toggle"
              aria-label={hqListDrawer ? t("app.nav.closeConversations") : t("app.nav.openConversations")}
              aria-expanded={hqListDrawer}
              onClick={() => {
                if (!hqListDrawer) {
                  // Never opened under a call's panel (#1640), as the session list's.
                  if (callActive(call.snap)) call.setMinimized(true);
                  else if (call.snap.phase !== "idle") call.dismiss();
                }
                setHqListDrawer(!hqListDrawer);
              }}
            >
              {hqListDrawer ? <PanelLeftClose size={18} /> : <Menu size={18} />}
            </button>
          ) : null}
          <SectionNav
            active={section}
            activeSub={subsection}
            sessionsPath={lastSessionPath}
            onNavigate={closeMobileDrawer}
          />
          {/* The SYS clock and the MISSION uptime readout are gone (#1085): decoration the operator
              asked to drop, and the width goes back to the nav. */}
          <span className="hud-topbar-actions">
            {/* The `?` and ⚙ that sat here moved into the operator menu (#1085). Ask sits beside
                the bell (#1294): it opens the right-hand sidebar on every route. Streamed through the
                Home Free relay, the connection's plate leads the corner (#1658); elsewhere it renders
                nothing. */}
            <RelayChip />
            <DesktopRelay desktop={config?.desktop} />
            {/* Calling HQ (#1397): ☎ beside HQ's own icon; it opens the call while one runs. On a
                phone the dashboard card and HQ's header carry Call: the bar has no width to spare. */}
            <CallButton variant="icon" testId="topbar-call" wideOnly />
            {/* HQ's working mark (#2103): what HQ is working on, left of its icon; hidden while
                nothing runs, queues or waits. It opens the tasks strip; the icon still opens HQ. */}
            <HqTasksMark />
            <AskToggle />
            <NotificationBell />
            <ToastHost />
            {/* LAST, hard against the edge, and it KEEPS ITS PLACE on a phone (#1058): the bell
                and the tile both carry `data-topbar-keep`, so the corner still answers "which
                account, and is anything waiting?" once the rest of the cluster rides the drawer.
                The attribute goes on a wrapper rather than inside `AnchoredMenu`, because which
                shell surface a menu lives in is the shell's business, not the menu's. */}
            <span className="operator-slot" data-topbar-keep="">
              <OperatorMenu
                username={config?.username}
                authMode={config?.auth_mode}
                onNavigate={closeMobileDrawer}
                onTour={() => setTourOpen(true)}
                onMoreSetup={() => setMoreSetupOpen(true)}
                onMakeItYours={brand.edition === "whitelabel" ? brandWizard.replay : undefined}
                onWhatsNew={whatsNew.open}
                whatsNewLabel={helpWhatsNew}
                version={version.displayVersion}
                avatarSrc={operatorAvatarSrc}
              />
            </span>
          </span>
        </header>
        {/* The on-call bar's row (#1397): under the top bar on every route while a call is
            minimised. It TAKES room in the grid, so it never covers a composer or a map window. */}
        <CallLayer />
        {/* `role="dialog"` + `aria-modal` ONLY while this is the off-canvas drawer (#940). A
            breakpoint is not a modal, and a docked column that claims to be one hides the rest of
            the page from assistive tech. */}
        <aside
          className="sidebar"
          ref={asideRef}
          // See `drawerIsParked`. React renders `inert` as a boolean attribute, so `false` omits
          // it — `undefined` and `false` behave the same here, and the explicit `false` says the
          // desktop case was considered rather than forgotten.
          inert={drawerIsParked}
          role={drawerIsModal ? "dialog" : undefined}
          tabIndex={drawerIsModal ? -1 : undefined}
          aria-modal={drawerIsModal ? true : undefined}
          aria-label={
            drawerIsModal
              ? railInSidebar
                ? t("app.sidebar.missions")
                : t("app.sidebar.sessions")
              : undefined
          }
        >
          {/* NO VISIBLE ✕, BUT A WAY OUT FROM INSIDE (#962). The operator asked for the ✕ gone, and
              touch users close the drawer on the scrim. That is not enough for a screen-reader user
              on a phone: the opener sits in the inert header, and the scrim is outside the dialog
              with tabIndex -1, so navigation restricted to the modal would have no dismiss at all.
              So the close control stays, visually hidden — announced as "Close, button" inside the
              labelled dialog, revealed only when a keyboard focuses it (see App.css). */}
          {drawerIsModal ? (
            <button
              type="button"
              className="sr-only sidebar-drawer-dismiss"
              onClick={closeMobileDrawer}
              data-testid="drawer-dismiss"
            >
              {t("app.sidebar.close")}
            </button>
          ) : null}
          {/* Header row (#548): the decorative "Sessions / SEC // 01" label gave way to the
            sort-order toggle — same chrome, functional content. The heading stays for the
            <aside> landmark's accessible name, visually hidden. */}
          <header
            className={`sidebar-head${railInSidebar ? " isMissionSection" : ""}`}
          >
            <h2 className="hud-h sr-only">
              {railInSidebar ? t("app.sidebar.missions") : t("app.sidebar.sessions")}
            </h2>
            {/* THE WHOLE CONTROL STANDS DOWN, NOT JUST ITS LABEL (#935, #937 review 1,
                finding 3). Hiding only the "Order" tag left Recent / Created rendered above the
                mission rail — and they were not merely inert: clicking Created wrote
                `session_list_order` to /api/prefs, so navigating to missions could silently
                re-sort the operator's SESSION list. An active control for the wrong collection
                is worse than a stale label. Missions have their own ordering and their own scope
                switch inside the rail; when they want an order control it will be theirs. */}
            {railInSidebar ? (
              /* THE HEAD ROW IS A ROW AGAIN (#948 P2). It collapsed to 0px when the ORDER control
                 stood down (#937), which left the mission rail without the 38px head the sessions
                 sidebar has. The visible tag is presentational — the sr-only heading above already
                 names the landmark — and the rail portals its counts into the slot beside it. */
              <>
                <span className="hud-tag" aria-hidden="true">
                  {t("app.sidebar.missions")}
                </span>
                <span
                  className="missionHeadSlot"
                  ref={setRailHeadEl}
                  data-testid="mission-head-slot"
                />
              </>
            ) : (
              <>
                <span className="hud-tag" id="list-order-label">
                  {t("app.sidebar.order")}
                </span>
                <span
                  className="hud-seg"
                  role="radiogroup"
                  aria-labelledby="list-order-label"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={listOrder === "recent_activity"}
                    onClick={() => chooseOrder("recent_activity")}
                    title={t("app.sidebar.recentTitle")}
                  >
                    {t("app.sidebar.recent")}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={listOrder === "created_at"}
                    onClick={() => chooseOrder("created_at")}
                    title={t("app.sidebar.createdTitle")}
                  >
                    {t("app.sidebar.created")}
                  </button>
                </span>
              </>
            )}
            {!isMobile && !collapsed && (
              <button
                type="button"
                className={`${actionButton.icon} list-toggle`}
                ref={deskToggleRef}
                aria-label={listToggleLabel}
                title={listToggleLabel}
                aria-expanded
                onClick={toggle}
                data-testid="list-close"
              >
                <PanelLeftClose size={18} aria-hidden="true" />
              </button>
            )}
          </header>
          {/* No action row here any more (#1085): Help and Settings live in the operator menu,
              which stays in the top bar at every width, and the drawer does not repeat the
              section nav either (#1069). */}
          <div className="sidebarBody">
            {railInSidebar && (
              /* The portal DESTINATION, part of the shell's own markup rather than created on
                 demand. The ref callback publishes the element on commit, which is what lets the
                 console read it from context instead of hunting for it by id in an effect. */
              <div
                id="mission-rail-slot"
                className="missionRailSlot"
                ref={setRailSlotEl}
              />
            )}
            {/* THE SESSION LIST STAYS MOUNTED on mission routes (#1233) — hidden, never unmounted,
                the same contract Settings keeps (#1129). Swapping it out for the rail threw away
                its rows and pages, so every return from Missions was a blocking reload. */}
            <SessionList onNavigate={closeMobileDrawer} hidden={railInSidebar} />
          </div>
          <footer className="sidebar-foot">
            {railInSidebar ? (
              /* The footer describes the list above it (#948 §1). Where that list is missions, the
                 rail portals its own telemetry here — mission count and held sessions — instead of
                 the session counts #937 had to relabel. */
              <span ref={setRailFootEl} data-testid="mission-foot-slot" />
            ) : (
              <span
                className="hud-tag"
                data-testid="sidebar-counts"
                title={t("app.sidebar.countsTitle")}
              >
                {rich(t("app.sidebar.counts", protect({ total: counts?.total ?? "—", live: counts?.live ?? "—" })), [
                  (s) => <b className="num">{s}</b>,
                  (s) => <b className="num">{s}</b>,
                ])}
              </span>
            )}
          </footer>
        </aside>
        {/* The closed list on a desktop: a strip in the list's place that opens it, as HQ's list
            closes to (#2850). The aside above stays mounted and hidden. */}
        {!isMobile && collapsed && !noSidebar && (
          <ListStrip
            openLabel={listToggleLabel}
            onOpen={toggle}
            openRef={deskToggleRef}
            newSession={!railInSidebar}
          />
        )}
        {/* Desktop sidebar resize handle (#507): a focusable separator in the gutter between the
          sidebar and pane panels. Not rendered on mobile (the drawer is fixed-width), while
          collapsed (no sidebar to size), or on Settings (#1129 — no sidebar there either). */}
        {!isMobile && !collapsed && !noSidebar && (
          <div
            className="sidebar-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label={
              railInSidebar ? t("app.sidebar.resizeMissions") : t("app.sidebar.resizeSessions")
            }
            aria-valuenow={sidebarW}
            aria-valuemin={MIN_W}
            aria-valuemax={maxSidebarW()}
            tabIndex={0}
            onPointerDown={onResizeDown}
            onPointerMove={onResizeMove}
            onPointerUp={onResizeUp}
            onDoubleClick={() => setSidebarW(DEFAULT_W)}
            onKeyDown={onResizeKey}
          >
            <span className="sidebar-resize-grip" aria-hidden="true" />
          </div>
        )}
        <button
          type="button"
          className="backdrop"
          ref={backdropRef}
          aria-label={
            railInSidebar ? t("app.sidebar.closeMissions") : t("app.sidebar.closeSessions")
          }
          tabIndex={-1}
          onClick={() => setNavOpen(false)}
        />
        <main className="terminal-pane" ref={mainRef}>
          <ChunkErrorBoundary>
            <Suspense
              fallback={
                <div className={shellStates.state}>
                  <Loader kind="radar" label={t("app.loading")} />
                </div>
              }
            >
              {/* The console reads the slot from here (#935) — see `railSlot.tsx`. */}
              <MissionRailSlotProvider value={railSlot}>
                <Routes>
                  {/* #2850: HQ's page is home; the new-session landing has its own path. */}
                  <Route path="/" element={<Navigate to={HOME_PATH} replace />} />
                  <Route path={NEW_SESSION_PATH} element={<NewSessionLanding />} />
                  {/* Canonical Settings form is /settings/:tab (#357); the bare path mounts the
                  same component, which replace-redirects to the first tab (state preserved). */}
                  <Route path="/settings" element={<Settings />} />
                  {/* Checklists were removed (#1653): both of their old addresses land on Playbooks. */}
                  <Route
                    path="/settings/ai-playbooks"
                    element={<Navigate to={PLAYBOOKS_PATH} replace />}
                  />
                  <Route path="/settings/:tab" element={<Settings />} />
                  {/* #1128: an agent's own page, and the agent Defaults, under the roster. */}
                  <Route path="/settings/agents/setup/new" element={<AgentSetup />} />
                  <Route path="/settings/agents/:agent" element={<Settings />} />
                  <Route path="/overview" element={<Overview />} />
                  <Route path={MISSION_PATH} element={<MissionControlRoute />} />
                  {/* The New-mission form is gone (#2152: HQ plans every mission). A link or
                      bookmark that meant "start a mission" opens HQ on a fresh conversation. */}
                  <Route
                    path={MISSION_NEW_PATH}
                    element={<Navigate to={HQ_PATH} state={{ hqCompose: true }} replace />}
                  />
                  <Route path={LEGACY_MISSION_PATH} element={<LegacyMissionRedirect />} />
                  <Route path={`${MISSION_PATH}/:missionId`} element={<MissionIdRedirect />} />
                  <Route
                    path={LEGACY_CHECKLISTS_PATH}
                    element={<Navigate to={PLAYBOOKS_PATH} replace />}
                  />
                  <Route path={AUTOMATIONS_PATH} element={<Automations />} />
                  <Route path={AUTOMATION_NEW_PATH} element={<AutomationEditor />} />
                  <Route path={`${AUTOMATIONS_PATH}/:id`} element={<AutomationRuns />} />
                  <Route path={`${AUTOMATIONS_PATH}/:id/flow`} element={<AutomationFlow />} />
                  <Route path={`${AUTOMATIONS_PATH}/:id/edit`} element={<AutomationEditor />} />
                  <Route path={DASHBOARD_PATH} element={<Dashboard />} />
                  {/* Ask's old page (#1171). `/ask` meant "ask HQ": since #1776 it opens HQ's
                      page on a new, empty thread (a phone's compose view, not the list). */}
                  <Route
                    path={ASK_PATH}
                    element={<Navigate to={HQ_PATH} state={{ hqCompose: true }} replace />}
                  />
                  {/* HQ's page (#1776): ONE route element for `/hq` and `/hq/c/<id>`, so the
                      console inside it survives the first send's `/hq` → `/hq/c/<id>`. */}
                  <Route path={HQ_PATH} element={<HqPage />} />
                  <Route path={`${HQ_PATH}/*`} element={<HqPage />} />
                  {/* #1440: the public gallery is a view inside Playbooks and Skills; the old
                      `/library/gallery[/<digest>][?kind=&id=]` links redirect into it. */}
                  <Route
                    path={`${GALLERY_PLAYBOOKS_PATH}/:digest?`}
                    element={<ContentGallery key="playbook" />}
                  />
                  <Route
                    path={`${GALLERY_SKILLS_PATH}/:digest?`}
                    element={<ContentGallery key="skill" />}
                  />
                  <Route path={`${GALLERY_PATH}/:digest?`} element={<LegacyGalleryRedirect />} />
                  <Route path={`${SKILLS_PATH}/:skillId?`} element={<SkillsLibrary />} />
                  <Route path={PLAYBOOK_NEW_PATH} element={<PlaybookEditor />} />
                  <Route path={`${PLAYBOOKS_PATH}/:playbookId/edit`} element={<PlaybookEditor />} />
                  <Route path={PLAYBOOKS_PATH} element={<Playbooks />} />
                  <Route path={SPECIALISTS_PATH} element={<Specialists />} />
                  <Route path={`${SPECIALISTS_PATH}/:specialistId`} element={<Specialists />} />
                  <Route path={`${SPECIALISTS_PATH}/create/new`} element={<Specialists />} />
                  <Route path={MISSION_PLANS_PATH} element={<MissionPlans />} />
                  <Route path={`${MISSION_PLANS_PATH}/:planId`} element={<MissionPlans />} />
                  <Route path={`${PLAYBOOKS_PATH}/:playbookId`} element={<Playbooks />} />
                  <Route path={NEW_PROJECT_PATH} element={<NewProject />} />
                  {/* The static `/projects/new` above outranks `:pid` (and a pid is always `p-…`). */}
                  <Route path={PROJECTS_PATH} element={<ProjectsIndex />} />
                  <Route path={`${PROJECTS_PATH}/:pid`} element={<ProjectPage />} />
                  <Route path={VARIABLES_PATH} element={<Variables />} />
                  <Route path={MCP_PATH} element={<McpServers />} />
                  <Route path={MCP_NEW_PATH} element={<McpWizard />} />
                  <Route path={MCP_SIGN_IN_RETURN_PATH} element={<McpSignInReturn />} />
                  <Route path={MCP_SERVER_ROUTE} element={<McpServer />} />
                  <Route path={MCP_SERVER_UPDATE_ROUTE} element={<McpUpdate />} />
                  <Route path={ACTIONS_PATH} element={<Actions />} />
                  <Route path={WORKFLOWS_PATH} element={<Workflows />} />
                  <Route path={WORKFLOW_SETUP_ROUTE} element={<WorkflowSetup />} />
                  <Route path={WORKFLOW_ROUTE} element={<WorkflowDetail />} />
                  <Route path={WEBHOOKS_PATH} element={<Webhooks />} />
                  <Route path={WEBHOOK_NEW_PATH} element={<WebhookNew />} />
                  <Route path={WEBHOOK_ROUTE} element={<WebhookDetail />} />
                  <Route path={MEMORY_PATH} element={<Memory />} />
                  <Route path={ARTIFACTS_PATH} element={<Artifacts />} />
                  <Route path={ARTIFACT_ROUTE} element={<ArtifactDetail />} />
                  {/* Shared repositories (#2347 P1): static segments, ranked above `:artifactId`. */}
                  <Route path={ROOMS_PATH} element={<Rooms />} />
                  <Route path={ROOM_ROUTE} element={<RoomView />} />
                  <Route path={PEER_ROOM_ROUTE} element={<PeerRoom />} />
                  <Route path={ARTIFACT_REPOS_PATH} element={<ArtifactRepos />} />
                  <Route path={ARTIFACT_REPO_ROUTE} element={<ArtifactRepo />} />
                  <Route path={PEER_REPO_ROUTE} element={<PeerArtifactRepo />} />
                  <Route path={PEER_REPO_ITEM_ROUTE} element={<PeerArtifactRepoItem />} />
                  <Route path="/templates" element={<Templates />} />
                  <Route path="/templates/new" element={<TemplateEditor />} />
                  <Route path="/templates/:id" element={<TemplateEditor />} />
                  <Route path="/s/:engine/:id" element={<SessionView />} />
                  {/* #2055: a session another instance shares, read only. Its own route and
                      tree: never the local session route, never a local session key. */}
                  <Route path={REMOTE_ROUTE} element={<RemoteSessionView />} />
                  <Route path={NIGHTJAR_GALLERY_PATH} element={<NightjarGallery />} />
                  <Route path="*" element={<Navigate to={HOME_PATH} replace />} />
                </Routes>
              </MissionRailSlotProvider>
            </Suspense>
          </ChunkErrorBoundary>
        </main>
        {/* A session or mission link from outside the app: open it the way this device was told
            to, or ask (#1232). Renders nothing unless it is asking. */}
        <EntryLinks />
        <footer className="hud-classbar">
          {/* Live telemetry (#1531): CPU, RAM and HQ's token use — never classification text. */}
          <FooterTelemetry />
          <span className="hud-footer-left">
            <span className="hud-tag">
              {config?.hostname
                ? t("app.footer.host", { host: config.hostname.toUpperCase() })
                : ""}
            </span>
            {version.displayVersion !== null && (
              <span className="hud-tag hud-version">
                {t("app.footer.version", { version: version.displayVersion })}
              </span>
            )}
          </span>
          {version.updateReady && (
            <button
              type="button"
              className="hud-update-chip"
              onClick={version.applyUpdate}
            >
              {version.server !== null
                ? t("app.footer.updateReadyVersion", { version: version.server })
                : t("app.footer.updateReady")}
            </button>
          )}
        </footer>
      </div>
      <SessionLimitHost />
      {(showSetup || wizardReplay) && (
        <Onboarding
          mode="wizard"
          onClose={() => {
            setSetupDismissed(true);
            setWizardReplay(false);
            // Completing (or skipping) setup covers the current notes, saved or not (#971).
            whatsNew.markSetupDone();
          }}
        />
      )}
      {tourOpen && (
        <Onboarding
          mode="tour"
          onClose={() => setTourOpen(false)}
          onRerunSetup={() => {
            setTourOpen(false);
            setWizardReplay(true);
          }}
          onWhatsNew={() => {
            setTourOpen(false);
            whatsNew.open();
          }}
        />
      )}
      {moreSetupOpen && (
        <Onboarding
          mode="more"
          onClose={() => setMoreSetupOpen(false)}
          onTour={() => {
            setMoreSetupOpen(false);
            setTourOpen(true);
          }}
          onRerunSetup={() => {
            setMoreSetupOpen(false);
            setWizardReplay(true);
          }}
        />
      )}
      {brandWizard.open && (
        <ChunkErrorBoundary>
          <Suspense fallback={null}>
            <BrandWizard onClose={brandWizard.close} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      {/* Portalled to <body>; mounted on its first open and kept (#1294). */}
      <AskSidebar />
      {whatsNew.release && (
        <WhatsNewDialog
          key={whatsNew.release.version}
          release={whatsNew.release}
          onDismiss={whatsNew.dismiss}
          onNavigate={(to) => {
            whatsNew.dismiss();
            navigate(to);
          }}
        />
      )}
      </MakeItYoursCtx.Provider>
      </WhatsNewCtx.Provider>
      </AskPanelContext.Provider>
    </SectionStateContext.Provider>
  );
}

/** `/pulse` was the mission route until #948. Bookmarks, notifications already sitting in the OS
 *  tray and push payloads the service worker cached still carry it, so it stays as a permanent
 *  replace-redirect. It keeps the query and hash, which is how `?m=<mission id>` survives the hop. */
function LegacyMissionRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: MISSION_PATH, search, hash }} replace />;
}

/** Path-shaped mission links share the existing console's query selector and validation. */
/** Missions, except a navigation that carried the New project wizard's "Plan a mission here"
 *  (`missionProjectId`, #1187): that opened the New-mission form, which is gone (#2152), so it
 *  opens HQ on a fresh conversation instead — an old history entry included. */
function MissionControlRoute() {
  const { state } = useLocation();
  if ((state as { missionProjectId?: unknown } | null)?.missionProjectId !== undefined)
    return <Navigate to={HQ_PATH} state={{ hqCompose: true }} replace />;
  return <MissionControl />;
}

function MissionIdRedirect() {
  const { pathname, search, hash } = useLocation();
  const query = new URLSearchParams(search);
  try {
    query.set("m", decodeURIComponent(pathname.slice(MISSION_PATH.length + 1)));
  } catch {
    query.set("m", "invalid");
  }
  return <Navigate to={{ pathname: MISSION_PATH, search: `?${query}`, hash }} replace />;
}

/** The pop-out window's root (`/pop/:engine/:id`): the session alone, with the same chunk-error
 *  and loading boundaries the shell gives its routes (a pane may load a lazy chunk). */
function PopoutRoute() {
  const t = useT();
  return (
    <ChunkErrorBoundary>
      <Suspense
        fallback={
          <div className={shellStates.state}>
            <Loader kind="radar" label={t("app.loading")} />
          </div>
        }
      >
        <PopoutSession />
      </Suspense>
    </ChunkErrorBoundary>
  );
}

export default function App() {
  // A DATA router, not <BrowserRouter> (#905 P2 review): `useBlocker` — the only way to hold
  // Back/Forward and every in-app link on a dirty editor — needs one. The whole shell hangs off
  // a single catch-all route; the `<Routes>` inside `Layout` keep working as descendant routes.
  const [router] = useState(() =>
    // #1735: under the relay the app lives at /connect/; the basename keeps every URL there.
    createBrowserRouter(
      [
        // A popped-out session (`/pop/:engine/:id`): its own window, beside the shell — never
        // inside it, so no session list, nav, top bar or footer is drawn around the session.
        { path: `${POPOUT_PATH}/:engine/:id`, element: <PopoutRoute /> },
        { path: "*", element: <Layout /> },
      ],
      APP_BASENAME ? { basename: APP_BASENAME } : undefined,
    ),
  );
  // A language whose catalogs loaded incompletely (offline, or gone after an upgrade) shows English
  // for what's missing and is tried again on the next navigation (#2614).
  useEffect(() => router.subscribe(retryIncompleteLanguage), [router]);
  return (
    <ConfigProvider>
      {/* The UI language (#2614), above everything that renders text. */}
      <LanguageProvider>
      {/* The product's identity (#2551 W1): the brand, the head and the tab's icon. */}
      <BrandFromConfig>
      {/* The engine roster (#853 P4): every agent-facing surface reads it; loaded once, above
          the router, so a navigation never refetches it. */}
      <EngineRosterProvider>
      <ThemeProvider>
        {/* The motion mode (#1531): one answer for CSS (data-motion) and every JS loop. */}
        <MotionProvider>
        <AccentProvider>
          <TermSizeProvider>
            <TermFontProvider>
              <TermSchemeProvider>
              <ApiLookProvider>
              <OverviewPrefsProvider>
                {/* ABOVE the router for the same reason (#1007), and with the same split: the
                  map's last SUCCESSFUL COMPLETE result is retained here, so re-entering
                  /overview renders warm instead of re-running the whole multi-page sequence
                  behind a blocking spinner. Data only — loading and cancellation stay
                  route-owned, because the route unmount is what cancels. */}
                <OverviewSessionsProvider>
                  {/* The dashboard's last reads, retained the same way and for the same reason
                    (#1223): coming back paints them at once and revalidates behind a bar. */}
                  <DashboardRetentionProvider>
                  <SessionsProvider>
                    {/* ABOVE the router (#936): the map's window records have to survive the
                      navigations they exist to be resilient to, and a provider inside the routed
                      tree would be remounted by exactly those. */}
                    <WorkspaceProvider>
                      {/* ABOVE the router too (#2102): HQ's one screen executor. A directive
                        that navigates unmounts the view it came from; the ones queued behind
                        it, and a map window waiting for the map to mount, must outlive that. */}
                      <ScreenProvider router={router}>
                        {/* ABOVE the router (#1397): a call to HQ survives navigation. */}
                        <CallProvider>
                          <RouterProvider router={router} />
                        </CallProvider>
                      </ScreenProvider>
                    </WorkspaceProvider>
                  </SessionsProvider>
                  </DashboardRetentionProvider>
                </OverviewSessionsProvider>
              </OverviewPrefsProvider>
              </ApiLookProvider>
              </TermSchemeProvider>
            </TermFontProvider>
          </TermSizeProvider>
        </AccentProvider>
        </MotionProvider>
      </ThemeProvider>
      </EngineRosterProvider>
      </BrandFromConfig>
      </LanguageProvider>
    </ConfigProvider>
  );
}
