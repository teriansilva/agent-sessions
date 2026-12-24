/** The work sections, as DATA (#1058).
 *
 *  Its own module so `SectionNav.tsx` exports a component and nothing else — the fast-refresh rule
 *  the repo lints for, and a real constraint rather than a style one: a file that mixes a component
 *  with the constants it renders loses hot-reload for the whole file.
 *
 *  Before this, two sections were `<Link>`s in `<nav aria-label="Main sections">` and two were
 *  unlabelled `.gear` icons in the action cluster beside Help and the bell — which is to say the
 *  app's own chrome did not agree on what a destination was. All of them live here now, and the top
 *  bar and the drawer render from the same array, so the next section is one entry rather than
 *  three edits that can disagree.
 *
 *  Dashboard leads, followed by HQ, Sessions, Workflows and Library (#2037, #2626). Missions is a
 *  view of HQ.
 *
 *  **The map is a view OF sessions (#1069)**: it lives in `children` of Sessions, which the bar
 *  paints as a sub-menu behind a chevron. The Sessions label itself still goes to the last session
 *  in one click — a sub-menu must not tax the common case to host the rare one. Ask is not here at
 *  all (#1294): it is the sidebar the corner icon beside the bell opens, on every route.
 *
 *  Settings is deliberately absent. It is a route, but it is not a work section — it is a utility
 *  surface, and it keeps its place in the corner cluster (and in the operator menu, which is what
 *  keeps it one tap away on a phone once the cluster collapses into the drawer).
 */
import {
  Bell,
  BookMarked,
  Brain,
  CalendarClock,
  Crosshair,
  FolderKanban,
  LayoutDashboard,
  MessagesSquare,
  Library,
  Package,
  Plug,
  Repeat,
  TerminalSquare,
  Network,
  Workflow,
  FileText,
  UsersRound,
  type LucideIcon,
} from "lucide-react";

import { t } from "../../lib/i18n/runtime";
import { MISSION_ID_RE } from "../../lib/missionLink";
import {
  ACTIONS_PATH,
  ARTIFACTS_PATH,
  AUTOMATIONS_PATH,
  DASHBOARD_PATH,
  LEGACY_MISSION_PATH,
  MAP_PATH,
  MCP_PATH,
  MEMORY_PATH,
  MISSION_PATH,
  MISSION_PLANS_PATH,
  PLAYBOOKS_PATH,
  PROJECTS_PATH,
  ROOMS_PATH,
  GALLERY_PATH,
  GALLERY_SKILLS_PATH,
  HQ_PATH,
  HQ_DISPATCHES_PATH,
  SKILLS_PATH,
  SPECIALISTS_PATH,
  SESSIONS_PATH,
  TEMPLATES_PATH,
  VARIABLES_PATH,
  WEBHOOKS_PATH,
  WORKFLOWS_PATH,
} from "../../lib/routes";

export type SectionId = "ask" | "sessions" | "mission" | "workflows" | "library";

/** An entry inside a section's sub-menu: Sessions has the session view, its map and rooms (#2527);
 *  Workflows has the workflows and automations; Library has templates, skills, specialists,
 *  playbooks, memory, artifacts and tools (#2626). Skills and Playbooks each hold their own Browse
 *  gallery view (#1440).
 *
 *  Variables, webhooks, actions and mission plans are pages WITHOUT an entry since #2626: each is
 *  a tab of (or a link from) the entry `activeSubsection` answers for its path. */
export type SubsectionId =
  | "hq"
  | "missions"
  | "dispatches"
  | "projects"
  | "sessions"
  | "map"
  | "rooms"
  | "workflows"
  | "templates"
  | "mcp"
  | "memory"
  | "artifacts"
  | "automations"
  | "playbooks"
  | "skills"
  | "specialists";

export interface Subsection {
  id: SubsectionId;
  label: string;
  Icon: LucideIcon;
  /** `null` for the session view, whose target is whichever session path was last on screen. */
  to: string | null;
  /** A live count the sub-menu draws beside the label (#2146): `notifications` is the bell's
   *  unread count, from the same store the badge reads. */
  count?: "notifications";
}

export interface Section {
  id: SectionId;
  label: string;
  Icon: LucideIcon;
  /** `null` for Sessions, whose target is whichever session path was last on screen. */
  to: string | null;
  /** The sub-menu. The FIRST child is the section's own destination, so the menu also names it. */
  children?: Subsection[];
  /** Still settling (#1085): the entry carries a small BETA tag. */
  beta?: boolean;
}

/** HQ's views (#2037), switched from the top bar's HQ sub-menu (a bottom sheet on a phone) — the
 *  only switcher since the in-page strip went (#2146). `dispatches` keeps its id (a wire key shared
 *  with the server's screen directives); the view it names is Notifications, at the same URL. */
export const HQ_VIEWS: Subsection[] = [
  { id: "hq", get label() { return t("shell.nav.conversations"); }, Icon: Crosshair, to: HQ_PATH },
  { id: "missions", get label() { return t("shell.nav.missions"); }, Icon: Crosshair, to: MISSION_PATH },
  { id: "dispatches", get label() { return t("shell.nav.notifications"); }, Icon: Bell, to: HQ_DISPATCHES_PATH, count: "notifications" },
  // Project administration (#2143): every project's setup on one page. At `/projects`, not under
  // `/hq` (see `PROJECTS_PATH`); this entry is what makes it a view of HQ.
  { id: "projects", get label() { return t("shell.nav.projects"); }, Icon: FolderKanban, to: PROJECTS_PATH },
];

export const SECTIONS: Section[] = [
  // The dashboard (#1123). The id stays `ask` so nothing keyed on it churns; Ask itself is no
  // longer a destination but the right-hand sidebar the corner icon opens (#1294).
  { id: "ask", get label() { return t("shell.nav.dashboard"); }, Icon: LayoutDashboard, to: DASHBOARD_PATH },
  // Keep the historical section id for retained shell state. HQ groups its existing views.
  {
    id: "mission", get label() { return t("shell.nav.hq"); }, Icon: Crosshair, to: HQ_PATH,
    children: HQ_VIEWS,
  },
  {
    id: "sessions",
    get label() { return t("shell.nav.sessions"); },
    Icon: TerminalSquare,
    to: null,
    children: [
      { id: "sessions", get label() { return t("shell.nav.sessions"); }, Icon: TerminalSquare, to: null },
      { id: "map", get label() { return t("shell.nav.sessionsMap"); }, Icon: Network, to: MAP_PATH },
      { id: "rooms", get label() { return t("shell.nav.rooms"); }, Icon: MessagesSquare, to: ROOMS_PATH },
    ],
  },
  // WORKFLOWS (#2626, the operator's D7 on #2603): what runs for you, and the automations behind
  // it, side by side. Automations keep their `/mission/...` URL (the server links
  // automation-failure notifications to `automationPath()`): an entry's section is its place in
  // this array, never its prefix.
  {
    id: "workflows",
    get label() { return t("shell.nav.workflows"); },
    Icon: Repeat,
    to: WORKFLOWS_PATH,
    children: [
      { id: "workflows", get label() { return t("shell.nav.workflows"); }, Icon: Repeat, to: WORKFLOWS_PATH },
      // Webhooks are a tab of this page, and Actions a link from its editor.
      { id: "automations", get label() { return t("shell.nav.automations"); }, Icon: CalendarClock, to: AUTOMATIONS_PATH },
    ],
  },
  // LIBRARY (#1294): content you store. Seven entries. Variables are a tab of Prompt Templates
  // and Mission plans a tab of Playbooks (#2626). (Checklists were removed in #1653.)
  {
    id: "library",
    get label() { return t("shell.nav.library"); },
    Icon: Library,
    to: TEMPLATES_PATH,
    children: [
      { id: "templates", get label() { return t("shell.nav.templates"); }, Icon: BookMarked, to: TEMPLATES_PATH },
      { id: "skills", get label() { return t("shell.nav.skills"); }, Icon: FileText, to: SKILLS_PATH },
      { id: "specialists", get label() { return t("shell.nav.specialists"); }, Icon: UsersRound, to: SPECIALISTS_PATH },
      { id: "playbooks", get label() { return t("shell.nav.playbooks"); }, Icon: Workflow, to: PLAYBOOKS_PATH },
      { id: "memory", get label() { return t("shell.nav.memory"); }, Icon: Brain, to: MEMORY_PATH },
      // What agents PUBLISHED (#1932): files and static sites at a stable link. "Artifacts"
      // everywhere: the menu, the page, the API, the agent tools and the URL.
      { id: "artifacts", get label() { return t("shell.nav.artifacts"); }, Icon: Package, to: ARTIFACTS_PATH },
      // #2163: third-party MCP servers. "Tools" in the menu and the page title (#2626).
      { id: "mcp", get label() { return t("shell.nav.tools"); }, Icon: Plug, to: MCP_PATH },
    ],
  },
];

/** Which section a pathname belongs to. `null` for Settings and anything else that is not a work
 *  section — the nav then highlights nothing, which is the honest answer.
 *
 *  Matching is EXACT except where a section genuinely owns a subtree (`/s/…` is a session,
 *  `/templates/…` is a template, `/mission/automations/…` is an automation). A blanket
 *  `startsWith` would claim `/dashboardx` for Dashboard and paint "you are here" on the wrong
 *  entry the first time someone adds a route sharing a prefix. */
export function activeSection(pathname: string): SectionId | null {
  const sub = activeSubsection(pathname);
  // The section is whichever one holds the entry: the array decides, never the path's prefix.
  if (sub !== null)
    return SECTIONS.find((s) => s.children?.some((c) => c.id === sub))?.id ?? null;
  // `/` redirects to the dashboard since #1525: it lights Dashboard for the render before it lands.
  if (pathname === DASHBOARD_PATH || pathname === "/") return "ask";
  return null;
}

/** Which sub-menu entry a pathname belongs to — `null` elsewhere.
 *  Same exact-match rule as `activeSection`, which derives the parents from this. */
export function activeSubsection(pathname: string): SubsectionId | null {
  // `/remote/…` (#2055) is a session another instance shares: it sits in the Sessions section,
  // beside the list its row is in.
  if (pathname === SESSIONS_PATH || pathname.startsWith("/s/") || pathname.startsWith("/remote/"))
    return "sessions";
  if (pathname === MAP_PATH) return "map";
  // Rooms OWNS its subtree (#2527): one room is `/rooms/<id>`.
  if (pathname === ROOMS_PATH || pathname.startsWith(`${ROOMS_PATH}/`)) return "rooms";
  // Workflows OWNS its subtree: a setup is `/workflows/new/<definition>`, one workflow `/workflows/<id>`.
  if (pathname === WORKFLOWS_PATH || pathname.startsWith(`${WORKFLOWS_PATH}/`)) return "workflows";
  if (pathname === TEMPLATES_PATH || pathname.startsWith(`${TEMPLATES_PATH}/`))
    return "templates";
  // Automations OWNS its subtree: one automation's run history and editor live under it.
  if (pathname === AUTOMATIONS_PATH || pathname.startsWith(`${AUTOMATIONS_PATH}/`))
    return "automations";
  // Variables are a tab of Prompt Templates (#2626); the page has no subtree.
  if (pathname === VARIABLES_PATH) return "templates";
  // Actions (#2248) is one page, linked from the automation editor: it lights Automations.
  if (pathname === ACTIONS_PATH) return "automations";
  // Webhooks are a tab of Automations (#2626) and OWN their subtree: a new one is
  // `/library/webhooks/new`, one webhook `/library/webhooks/<id>`.
  if (pathname === WEBHOOKS_PATH || pathname.startsWith(`${WEBHOOKS_PATH}/`)) return "automations";
  // MCP servers OWNS its subtree: the wizard is `/library/mcp/new`, a server `/library/mcp/<id>`.
  if (pathname === MCP_PATH || pathname.startsWith(`${MCP_PATH}/`)) return "mcp";
  if (pathname === MEMORY_PATH) return "memory";
  // Artifacts OWNS its subtree: one artifact's page is `/library/artifacts/<id>`.
  if (pathname === ARTIFACTS_PATH || pathname.startsWith(`${ARTIFACTS_PATH}/`)) return "artifacts";
  // The public gallery is a view of Skills / Playbooks (#1440); its old bare and digest links
  // land on Playbooks, so they light that entry while they redirect.
  if (pathname === SKILLS_PATH || pathname.startsWith(`${SKILLS_PATH}/`)) return "skills";
  if (pathname === SPECIALISTS_PATH || pathname.startsWith(`${SPECIALISTS_PATH}/`))
    return "specialists";
  // Mission plans are a tab of Playbooks (#2626).
  if (pathname === MISSION_PLANS_PATH || pathname.startsWith(`${MISSION_PLANS_PATH}/`))
    return "playbooks";
  if (pathname === GALLERY_SKILLS_PATH || pathname.startsWith(`${GALLERY_SKILLS_PATH}/`))
    return "skills";
  if (pathname === GALLERY_PATH || pathname.startsWith(`${GALLERY_PATH}/`)) return "playbooks";
  if (pathname === PLAYBOOKS_PATH || pathname.startsWith(`${PLAYBOOKS_PATH}/`)) return "playbooks";
  // Projects OWNS its subtree: one project's page and the New project wizard live under it.
  if (pathname === PROJECTS_PATH || pathname.startsWith(`${PROJECTS_PATH}/`)) return "projects";
  if (pathname === HQ_DISPATCHES_PATH || pathname.startsWith(`${HQ_DISPATCHES_PATH}/`)) return "dispatches";
  if (pathname === HQ_PATH || pathname.startsWith(`${HQ_PATH}/`)) return "hq";
  if (pathname === MISSION_PATH || pathname === LEGACY_MISSION_PATH || (pathname.startsWith(`${MISSION_PATH}/`) && MISSION_ID_RE.test(pathname.slice(MISSION_PATH.length + 1)))) return "missions";
  return null;
}
