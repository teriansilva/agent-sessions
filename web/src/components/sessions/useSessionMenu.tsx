import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  Bot,
  BotOff,
  CornerDownRight,
  CornerLeftUp,
  Crosshair,
  ExternalLink,
  Eye,
  EyeOff,
  FolderInput,
  Package,
  Pencil,
  ScrollText,
  Shapes,
  Sparkles,
  Star,
  Tag,
} from "lucide-react";
import { Suspense, useCallback, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { isNewSessionPlaceholder } from "../../app/sessionsStore";
import {
  engineName,
  parseSessionKey,
  sessionPathFromKey,
} from "../../lib/format";
import { missionLink } from "../../lib/missionLink";
import { popOutSession, useInPopout } from "../../lib/popout";
import type { ProjectRef, Session } from "../../types/api";
import type { RowMenuEntry } from "../sidebar/RowMenu";
import { MoveToProjectModal } from "../sidebar/MoveToProjectModal";
import { ClusterPickerModal } from "../sidebar/ClusterPickerModal";
import { useBrand } from "../../app/brand";
import { useConfig } from "../../app/config";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { api, ApiError } from "../../lib/api";
import { announceClustersChanged } from "../../lib/clusterEvents";
import { clusterProjectId } from "../../lib/clusters";
import { shortCwd } from "../../lib/format";
import rowStyles from "../sidebar/SessionList.module.css";
import { HandoffModal } from "../terminal/HandoffModal";
import { SessionRecapModal } from "../terminal/SessionRecapModal";
import { AdoptToMissionModal } from "./AdoptToMissionModal";
import { ArchiveSubagentsDialog } from "./ArchiveSubagentsDialog";
import { NestUnderModal } from "./NestUnderModal";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { announceLineageChanged } from "../../lib/lineageEvents";
import { engineLabel, isAgent, runtimeHint, useEngineRoster } from "../../app/engineRoster";
import { SharePeerModal, SharePubliclyModal } from "../federation/lazyFederation";
import { shareMenuEntries, type ShareSubject } from "./shareAction";
import { SessionActivationDialog } from "../artifacts/ActivationDialog";

/** What a surface wires into the session menu. The sidebar backs these with its list's in-place
 *  row patches; the Overview map backs them with the same api calls plus a map refetch (#968). */
export interface SessionMenuHandlers {
  onToggleArchive: (id: string, currentlyArchived: boolean) => Promise<void>;
  /** Favorite toggle (#122): flips the row's `sticky` flag. */
  onToggleFavorite: (id: string, value: boolean) => Promise<void>;
  /** AI review (#356). Undefined while the feature is unconfigured — the items are hidden. */
  onReviewNow?: (id: string) => Promise<void>;
  onToggleReviewExcluded?: (id: string, excluded: boolean) => Promise<void>;
  onToggleOrchestratorExcluded?: (id: string, excluded: boolean) => Promise<void>;
  /** Reassign to a project entity, or `null` to unassign (#424 Phase 5b). */
  onSetProject: (id: string, ref: ProjectRef | null) => Promise<void>;
  /** Rename / Set tag. The EDITOR belongs to the surface: the sidebar edits inline in the row,
   *  the map opens a dialog, because a field inside React Flow's zoom transform is unreadable. */
  onEdit: (mode: "title" | "tag") => void;
}

/** A session's handoff peers (#597 Phase 2). A row can be the TARGET of one handoff and the SOURCE
 *  of another — a chained session carries BOTH, so both come back (Hermes on #703: `from || to`
 *  hid the outbound half of a chain). Shared by the menu's backlinks and the row's badges. */
export function sessionPeers(s: Session) {
  return (
    [
      { key: s.handoff_from ?? "", inbound: true },
      { key: s.handoff_to ?? "", inbound: false },
    ] as const
  )
    .filter((p) => p.key)
    .map((p) => ({
      ...p,
      parsed: parseSessionKey(p.key),
      path: sessionPathFromKey(p.key),
    }))
    .filter((p) => p.parsed !== null);
}

export interface SessionMenu {
  items: RowMenuEntry[];
  /** The dialogs the menu opens (brief, hand off, share, move, adopt). Render it wherever the surface
   *  keeps its overlays; each one portals or positions itself. */
  dialogs: ReactNode;
  /** True while one of those dialogs is open — a surface that unmounts its menu host when the
   *  menu closes must keep it while this holds, or the dialog would vanish with it. */
  dialogOpen: boolean;
  reviewing: boolean;
  busy: boolean;
  /** Run a mutation with the menu's items disabled; the sidebar's inline editor uses it too. */
  runBusy: (fn: () => Promise<void>) => Promise<void>;
}

/** The session ⋯ menu — ONE implementation for every surface that offers it (#968): the sidebar
 *  row (#384) and the Overview map's chips and windows. Two copies of this list is how the two
 *  surfaces would drift, so the items, their order, their accessible names, and the dialogs they
 *  open all live here.
 *
 *  Items are assembled as logical groups joined by `pushGroup`, which inserts a separator only
 *  *between* non-empty groups, so an absent group (no peers, AI-review not configured) never
 *  leaves a doubled or leading rule. Group order: primary session actions (mirrored from the
 *  pane header) → Share → mission → handoff provenance backlinks → AI-review → row management. Busy
 *  items stay in place (aria-disabled) rather than being removed, so the menu doesn't reflow. */
export function useSessionMenu(
  s: Session,
  h: SessionMenuHandlers,
  opts: {
    /** `reviewInFlight`: a review of this session is already running, started by a menu host that
     *  may no longer exist (#968 review). Review now stays disabled until it settles. */
    reviewInFlight?: boolean;
    /** Session items to leave out (#1329): a window's merged menu carries these as PANE actions
     *  instead (a chip when the bar has room, the pane group when it does not), so the session
     *  group must not name them twice. Applied BEFORE `pushGroup`, so dropping a whole group
     *  leaves no leading or doubled separator. */
    omit?: ReadonlySet<string>;
  } = {},
): SessionMenu {
  // Re-render when the engine roster lands or changes (#853 P4): this renders agent names,
  // badges or colours, which come from the roster, not from a client-side list.
  useEngineRoster();
  const t = useT();
  const brand = useBrand();
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  // "Move to project" picker (#424 Phase 5b) — the keyboard path for drag-to-reassign.
  const [moving, setMoving] = useState(false);
  const [moveReturnFocus, setMoveReturnFocus] = useState<HTMLElement | null>(null);
  // "Adopt to mission" (#948 P5) — the same picker the pane header opens.
  const [adopting, setAdopting] = useState(false);
  // "Archive only this / with N subagents" (#2325): a main session with subagents asks first.
  const [archivingTree, setArchivingTree] = useState<{ returnFocus: HTMLElement | null } | null>(
    null,
  );
  const [adoptReturnFocus, setAdoptReturnFocus] = useState<HTMLElement | null>(null);
  // Session brief (Recap) + Hand off, mirrored from the terminal header (#597 follow-up).
  const [recapOpen, setRecapOpen] = useState(false);
  const [recapReturnFocus, setRecapReturnFocus] = useState<HTMLElement | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffReturnFocus, setHandoffReturnFocus] = useState<HTMLElement | null>(null);
  // Artifacts (#1932 P2): this session's OFF / PRIVATE / PUBLIC, as a dialog.
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [artifactsReturnFocus, setArtifactsReturnFocus] = useState<HTMLElement | null>(null);
  // Share (#2173): the same two dialogs the pane header opens, keyed to this session.
  const [sharing, setSharing] = useState<{
    which: "public" | "peer";
    returnFocus: HTMLElement | null;
  } | null>(null);
  const navigate = useNavigate();
  const inPopout = useInPopout();
  // Which pane draws this session, asked of the roster (never an engine id): `api` is a
  // conversation, `pty` a terminal. Anything else (a chat pane, an engine the roster does not
  // know yet) is neither shareable nor adoptable from here.
  const runtime = runtimeHint(s.engine);
  const shareSubject: ShareSubject | null =
    runtime === "api" ? "api" : runtime === "pty" ? "terminal" : null;

  const runBusy = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  }, []);

  // "Move to cluster" (#1997): the same picker pattern. Offered when clusters are on and the
  // session can be in one: not archived, and KNOWN to be held by no mission (a mission is its
  // group; an unknown membership offers nothing).
  const clustersOn = useConfig()?.clusters?.enabled ?? false;
  const canCluster = clustersOn && !s.archived && s.mission === null;
  const [clustering, setClustering] = useState(false);
  const [clusterReturnFocus, setClusterReturnFocus] = useState<HTMLElement | null>(null);
  const [clusterError, setClusterError] = useState<Said | null>(null);
  const placeInCluster = async (clusterId: string | null) => {
    setClusterError(null);
    // No shortcut for the cluster the session is already in: the row cannot tell an automatic
    // membership from a placement, and choosing it here is how the operator pins the session
    // where HQ put it ("stays where you put it"). The server's write is idempotent.
    setBusy(true);
    try {
      await api.placeSession(s.id, clusterId);
      setClustering(false);
      announceClustersChanged();
    } catch (e) {
      // The dialog stays open with the server's reason (another project, a mission took it).
      setClusterError(e instanceof ApiError ? e.message : keep("sessions.menu.failed"));
    } finally {
      setBusy(false);
    }
  };

  // "Nest under…" / "Make main session": the operator's own lineage link. Offered on a live row
  // with a real id (the server refuses an archived session and cannot canonicalize a placeholder).
  const canNest = !s.archived && !isNewSessionPlaceholder(s.id);
  const [nesting, setNesting] = useState<{ returnFocus: HTMLElement | null } | null>(null);
  const [nestError, setNestError] = useState<string | null>(null);
  // "Make main session" is one tap with no dialog of its own, so a refusal opens one: the
  // server's reason, Try again and Close (Hermes on PR #2722: never fail without a word).
  const [mainError, setMainError] = useState<{
    text: string;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const setParent = async (parent: string | null) => {
    setNestError(null);
    setBusy(true);
    const returnFocus = document.activeElement as HTMLElement | null;
    try {
      await api.setSessionParent(s.id, parent);
      setNesting(null);
      setMainError(null);
      announceLineageChanged();
    } catch (e) {
      const text = e instanceof ApiError ? e.message : t("sessions.menu.failed");
      // Nesting: the picker stays open with the server's reason (a cycle, a session that left
      // the list). Make main session: the reason opens its own notice.
      if (parent !== null) setNestError(text);
      else setMainError((m) => ({ text, returnFocus: m?.returnFocus ?? returnFocus }));
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (ref: ProjectRef | null) => {
    setMoving(false);
    const current = s.project.kind === "project" ? s.project.id : null;
    const next = ref && ref.kind === "project" ? ref.id : null;
    if (next === current) return; // chose the current assignment → no-op
    await runBusy(() => h.onSetProject(s.id, ref));
  };

  const reviewNow = async () => {
    if (!h.onReviewNow) return;
    setReviewing(true);
    try {
      await h.onReviewNow(s.id);
    } catch {
      /* fail-soft (#356): the last good result + its stale age keep showing */
    } finally {
      setReviewing(false);
    }
  };

  const reviewBusy = reviewing || !!opts.reviewInFlight;

  const items: RowMenuEntry[] = [];
  const pushGroup = (group: RowMenuEntry[]) => {
    if (group.length === 0) return;
    if (items.length > 0) items.push("separator");
    items.push(...group);
  };

  // Primary actions, mirrored from the terminal header (#597 follow-up): the session brief and
  // Hand off. Handoff is offered for every engine except `shell` — the header's `canHandoff` gate
  // (no agent transcript to seed). Each stashes the focused element so focus returns on close.
  // `omit` (#1329) drops an item whose pane action a window's merged menu carries instead.
  const omit = opts.omit;
  const primary: RowMenuEntry[] = [];
  if (!omit?.has("brief")) {
    primary.push({
      key: "brief",
      label: t("sessions.menu.brief"),
      ariaLabel: t("sessions.menu.briefAria"),
      icon: <ScrollText size={15} />,
      onSelect: () => {
        setRecapReturnFocus(document.activeElement as HTMLElement | null);
        setRecapOpen(true);
      },
    });
  }
  // Only an engine with an agent behind it can be handed off (#853 P4 — the roster, not an id).
  if (isAgent(s.engine) && !omit?.has("handoff")) {
    primary.push({
      key: "handoff",
      label: t("sessions.menu.handoff"),
      ariaLabel: t("sessions.menu.handoffAria"),
      icon: <ArrowLeftRight size={15} />,
      onSelect: () => {
        setHandoffReturnFocus(document.activeElement as HTMLElement | null);
        setHandoffOpen(true);
      },
    });
  }
  // Pop out: the session alone in its own window or tab. Not offered inside a pop-out (it already
  // is one) or for an unreconciled `new-<uuid>` placeholder (nothing to attach to). It runs inside
  // the click, which is what lets the browser open the window.
  if (!inPopout && !isNewSessionPlaceholder(s.id)) {
    primary.push({
      key: "popout",
      label: t("sessions.menu.popout"),
      ariaLabel: t("sessions.menu.popoutAria"),
      icon: <ExternalLink size={15} />,
      onSelect: () => {
        popOutSession(s.id);
      },
    });
  }
  pushGroup(primary);

  // Share (#2173): Public… and Peer…, the pane header's two choices under the same keys. The
  // header's gate: a live row with a real id (the server refuses an archived session and cannot
  // canonicalize a `new-<uuid>` placeholder). Public is listed but off on a terminal session, with
  // the reason: public links cover API sessions only (#1404). `omit` (#1329) drops what a window's
  // pane already offers; with both gone the group, label included, is absent.
  if (shareSubject && !s.archived && !isNewSessionPlaceholder(s.id)) {
    const open = (which: "public" | "peer") => () =>
      setSharing({ which, returnFocus: document.activeElement as HTMLElement | null });
    pushGroup(
      shareMenuEntries({
        subject: shareSubject,
        onPublic: open("public"),
        onPeer: open("peer"),
        omit,
      }),
    );
  }

  // Mission membership (#948 P5). `mission` ABSENT means the server could not read the store, so
  // neither item is offered: "Adopt" would advertise a mutation nobody checked, and "Open" would
  // name a mission nobody read. Archived rows and an unreconciled `new-<uuid>` placeholder (which
  // `canonical_key` refuses) are not adoptable either. Adopt is offered for an API session only
  // (#2173): the server refuses every terminal one (#1902). The roster does not carry mission
  // readiness, so a not-yet-ready API client is still refused and the dialog shows the reason.
  if (s.mission !== undefined && !s.archived && !isNewSessionPlaceholder(s.id)) {
    const held = s.mission;
    // `omit` (#1329): the window's merged menu carries the mission action as a pane action.
    const missionItem: RowMenuEntry | null = held
      ? omit?.has("open-mission")
        ? null
        : {
            key: "open-mission",
            label: t("sessions.menu.openMission"),
            ariaLabel: t("sessions.menu.openMissionAria", { title: held.title }),
            icon: <Crosshair size={15} />,
            onSelect: () => navigate(missionLink(held.id)),
          }
      : omit?.has("adopt-mission") || runtime !== "api"
        ? null
        : {
            key: "adopt-mission",
            label: t("sessions.menu.adopt"),
            ariaLabel: t("sessions.menu.adoptAria"),
            icon: <Crosshair size={15} />,
            disabled: busy,
            onSelect: () => {
              setAdoptReturnFocus(document.activeElement as HTMLElement | null);
              setAdopting(true);
            },
          };
    if (missionItem) pushGroup([missionItem]);
  }

  // Artifacts (#1932 P2, board 4 a): the tool's mode for this session's NEXT launch. Only an agent
  // can take a tool; an archived row or an unreconciled placeholder has no launch to configure.
  if (isAgent(s.engine) && !s.archived && !isNewSessionPlaceholder(s.id) && !omit?.has("artifacts")) {
    pushGroup([
      {
        key: "artifacts",
        label: t("sessions.menu.artifacts"),
        ariaLabel: t("sessions.menu.artifactsAria"),
        icon: <Package size={15} />,
        onSelect: () => {
          setArtifactsReturnFocus(document.activeElement as HTMLElement | null);
          setArtifactsOpen(true);
        },
      },
    ]);
  }

  // Handoff provenance backlinks (#597 Phase 2): route to a peer session. Peer ids are display
  // strings — a peer may be archived/deleted, so this just navigates and lets that route render
  // its own empty state.
  const peerItems: RowMenuEntry[] = [];
  for (const p of sessionPeers(s)) {
    const path = p.path;
    if (!path || !p.parsed) continue;
    peerItems.push({
      key: p.inbound ? "handoff-source" : "handoff-target",
      label: p.inbound ? t("sessions.menu.handoffSource") : t("sessions.menu.handoffTarget"),
      ariaLabel: p.inbound
        ? t("sessions.menu.handoffSourceAria", { engine: engineName(p.parsed.engine) })
        : t("sessions.menu.handoffTargetAria", { engine: engineName(p.parsed.engine) }),
      icon: <ArrowLeftRight size={15} />,
      onSelect: () => navigate(path),
    });
  }
  pushGroup(peerItems);

  // AI-review actions — present only when the review handlers were passed down
  // (ai_review.configured); the exclude item flips its label for an excluded row.
  const reviewItems: RowMenuEntry[] = [];
  if (h.onReviewNow && !s.review_excluded) {
    reviewItems.push({
      key: "review",
      label: t("sessions.menu.review"),
      ariaLabel: t("sessions.menu.reviewAria"),
      icon: <Sparkles size={15} className={reviewBusy ? rowStyles.spin : undefined} />,
      disabled: busy || reviewBusy,
      onSelect: () => void reviewNow(),
    });
  }
  const onToggleReviewExcluded = h.onToggleReviewExcluded;
  if (onToggleReviewExcluded) {
    reviewItems.push({
      key: "exclude",
      label: s.review_excluded ? t("sessions.menu.includeReview") : t("sessions.menu.excludeReview"),
      icon: s.review_excluded ? <Eye size={15} /> : <EyeOff size={15} />,
      disabled: busy || reviewBusy,
      onSelect: () =>
        void runBusy(() => onToggleReviewExcluded(s.id, !s.review_excluded)),
    });
  }
  const onToggleOrchestratorExcluded = h.onToggleOrchestratorExcluded;
  if (onToggleOrchestratorExcluded) {
    // Separate entry from "Exclude from AI review" on purpose: this withdraws only the
    // orchestrator's agency. The session keeps its summary and its needs-you flag.
    reviewItems.push({
      key: "orchestrate",
      label: s.orchestrator_excluded
        ? t("sessions.menu.includeAutomation")
        : t("sessions.menu.excludeAutomation"),
      icon: s.orchestrator_excluded ? <Bot size={15} /> : <BotOff size={15} />,
      disabled: busy,
      onSelect: () =>
        void runBusy(() =>
          onToggleOrchestratorExcluded(s.id, !s.orchestrator_excluded),
        ),
    });
  }
  pushGroup(reviewItems);

  // Row management: favorite / rename / tag / move / archive.
  pushGroup([
    {
      // Favorite toggle (#508): the visible ★ lives as a small prefix on the row's meta line;
      // this item carries the on/off accessible state.
      key: "favorite",
      label: s.sticky ? t("sessions.menu.unfavorite") : t("sessions.menu.favorite"),
      ariaLabel: s.sticky ? t("sessions.menu.unfavoriteAria") : t("sessions.menu.favoriteAria"),
      icon: <Star size={15} fill={s.sticky ? "currentColor" : "none"} />,
      disabled: busy,
      onSelect: () => void runBusy(() => h.onToggleFavorite(s.id, !s.sticky)),
    },
    {
      key: "rename",
      label: t("sessions.menu.rename"),
      ariaLabel: t("sessions.menu.renameAria"),
      icon: <Pencil size={15} />,
      disabled: busy,
      onSelect: () => h.onEdit("title"),
    },
    {
      // Custom tag (#551): the same editor as Rename, seeded with the current tag.
      key: "tag",
      label: s.tag ? t("sessions.menu.editTag") : t("sessions.menu.setTag"),
      ariaLabel: s.tag ? t("sessions.menu.editTagAria") : t("sessions.menu.setTagAria"),
      icon: <Tag size={15} />,
      disabled: busy,
      onSelect: () => h.onEdit("tag"),
    },
    {
      key: "move",
      label: t("sessions.menu.move"),
      ariaLabel: t("sessions.menu.moveAria"),
      icon: <FolderInput size={15} />,
      disabled: busy,
      onSelect: () => {
        // The trigger had focus when the menu item fired; restore to it when the modal closes.
        setMoveReturnFocus(document.activeElement as HTMLElement | null);
        setMoving(true);
      },
    },
    ...(canCluster
      ? [
          {
            key: "cluster",
            label: t("sessions.menu.cluster"),
            ariaLabel: t("sessions.menu.clusterAria"),
            icon: <Shapes size={15} />,
            disabled: busy,
            onSelect: () => {
              setClusterReturnFocus(document.activeElement as HTMLElement | null);
              setClusterError(null);
              setClustering(true);
            },
          },
        ]
      : []),
    ...(canNest
      ? [
          {
            key: "nest",
            label: t("sessions.menu.nest"),
            ariaLabel: t("sessions.menu.nestAria"),
            icon: <CornerDownRight size={15} />,
            disabled: busy,
            onSelect: () => {
              setNestError(null);
              setNesting({ returnFocus: document.activeElement as HTMLElement | null });
            },
          },
        ]
      : []),
    ...(canNest && s.parent_key
      ? [
          {
            key: "make-main",
            label: t("sessions.menu.makeMain"),
            ariaLabel: t("sessions.menu.makeMainAria"),
            icon: <CornerLeftUp size={15} />,
            disabled: busy,
            onSelect: () => void setParent(null),
          },
        ]
      : []),
    {
      key: "archive",
      label: s.archived ? t("sessions.menu.unarchive") : t("sessions.menu.archive"),
      ariaLabel: s.archived ? t("sessions.menu.unarchiveAria") : t("sessions.menu.archiveAria"),
      icon: s.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
      disabled: busy,
      onSelect: () => {
        if (!s.archived && (s.descendant_count ?? 0) > 0) {
          setArchivingTree({ returnFocus: document.activeElement as HTMLElement | null });
          return;
        }
        void runBusy(() => h.onToggleArchive(s.id, s.archived));
      },
    },
  ]);

  const dialogs = (
    <>
      {archivingTree && (
        <ArchiveSubagentsDialog
          s={s}
          onArchiveOnly={() => runBusy(() => h.onToggleArchive(s.id, false))}
          onClose={() => setArchivingTree(null)}
          returnFocusTo={archivingTree.returnFocus}
        />
      )}
      {adopting && (
        <AdoptToMissionModal
          session={s}
          sessionKey={s.id}
          onClose={() => setAdopting(false)}
          returnFocusTo={adoptReturnFocus}
        />
      )}
      <Suspense fallback={null}>
        {sharing?.which === "public" && (
          <SharePubliclyModal
            sessionKey={s.id}
            title={s.title || t("sessions.menu.shareTitle", { product: brand.name })}
            agent={engineLabel(s.engine)}
            onClose={() => setSharing(null)}
            returnFocusTo={sharing.returnFocus}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {sharing?.which === "peer" && shareSubject && (
          <SharePeerModal
            kind={shareSubject}
            sessionKey={s.id}
            title={s.title || t("sessions.menu.shareTitle", { product: brand.name })}
            agent={engineLabel(s.engine)}
            // As the pane's own mount (#2061): a mission-held session is never offered Send.
            missionHeld={!!s.mission}
            onClose={() => setSharing(null)}
            returnFocusTo={sharing.returnFocus}
          />
        )}
      </Suspense>
      {moving && (
        <MoveToProjectModal
          session={s}
          onCancel={() => setMoving(false)}
          onMove={(ref) => void handleMove(ref)}
          returnFocusTo={moveReturnFocus}
        />
      )}
      {nesting && (
        <NestUnderModal
          session={s}
          onPick={(p) => void setParent(p.id)}
          onCancel={() => setNesting(null)}
          busy={busy}
          error={nestError}
          returnFocusTo={nesting.returnFocus}
        />
      )}
      {mainError && (
        <ConfirmDialog
          tag={t("sessions.menu.makeMainTag")}
          title={t("sessions.menu.makeMainFailed")}
          cancelLabel={t("sessions.menu.close")}
          confirmLabel={t("sessions.menu.tryAgain")}
          busy={busy}
          onCancel={() => setMainError(null)}
          onConfirm={() => void setParent(null)}
          returnFocusTo={mainError.returnFocus}
          markers={{ dialog: { "data-testid": "make-main-error" } }}
        >
          <p>{mainError.text}</p>
        </ConfirmDialog>
      )}
      {clustering && (
        <ClusterPickerModal
          heading={t("sessions.menu.clusterHeading")}
          subjectLabel={t("sessions.menu.clusterSubject")}
          subject={s.title || shortCwd(s.cwd)}
          projectId={clusterProjectId(s.project)}
          currentId={s.cluster?.id}
          allowCreate
          onRelease={s.cluster ? () => void placeInCluster(null) : undefined}
          onPick={(c) => void placeInCluster(c.id)}
          onCancel={() => setClustering(false)}
          busy={busy}
          error={clusterError && said(t, clusterError)}
          returnFocusTo={clusterReturnFocus}
        />
      )}
      {/* The same modals the terminal header mounts, keyed to this session — no need to open it
          first (#597 follow-up). */}
      {recapOpen && (
        <SessionRecapModal
          sessionId={s.id}
          engine={s.engine}
          title={s.title}
          project={s.project}
          lastMtime={s.last_mtime}
          // The same resolver the row's own dot uses (#744) — one session, one status, whichever
          // surface you open the brief from.
          statusRow={s}
          summary={s.ai_summary}
          recap={s.ai_recap}
          interventionRequired={s.intervention_required}
          interventionReason={s.intervention_reason}
          reviewedAt={s.reviewed_at}
          reviewExcluded={s.review_excluded}
          onClose={() => setRecapOpen(false)}
          returnFocusTo={recapReturnFocus}
        />
      )}
      {artifactsOpen && (
        <SessionActivationDialog
          session={s}
          onClose={() => setArtifactsOpen(false)}
          returnFocusTo={artifactsReturnFocus}
        />
      )}
      {handoffOpen && (
        <HandoffModal
          sessionId={s.id}
          engine={s.engine}
          title={s.title}
          onClose={() => setHandoffOpen(false)}
          returnFocusTo={handoffReturnFocus}
        />
      )}
    </>
  );

  return {
    items,
    dialogs,
    dialogOpen:
      archivingTree !== null ||
      adopting ||
      moving ||
      clustering ||
      nesting !== null ||
      mainError !== null ||
      recapOpen ||
      handoffOpen ||
      artifactsOpen ||
      sharing !== null,
    reviewing: reviewBusy,
    busy,
    runBusy,
  };
}
