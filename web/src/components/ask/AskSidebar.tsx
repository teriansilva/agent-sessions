/** HQ (Ask until #1525), as a right-hand sidebar on every route (#1294).
 *
 *  The operator wanted Ask one tap away wherever they are, not a page under Dashboard (#1171). The
 *  corner icon beside the bell (`AskToggle`) opens this panel, which slides in from the right edge
 *  and hosts the same `AskConsole` the page did.
 *
 *  **Mounted on first open, then kept.** The console stays mounted while the panel is closed
 *  (hidden and `inert`), so a conversation outlives closing the panel and navigating — ask, open a
 *  match, come back to the thread. Since #1443 the conversation is also kept on the server, so a
 *  reload reopens the latest one (`AskConsole`'s note). NEEDS YOU membership (the answer rows' marker and ⓘ) is read
 *  only while the panel is OPEN, so a closed panel does not poll.
 *
 *  **Two forms, one panel.** Above 800px it is NON-modal and DOCKED (#2611): the shell reserves
 *  its width (`.app.hqRail` → `--hq-reserve`, the same `--hq-rail-w` this panel is wide), so the
 *  content shifts left and nothing — the pane's header actions, the footer's update chip — is
 *  under it. It closes on ✕, Escape inside it, or the icon. At ≤800px (the shell's mobile line)
 *  it covers most of the page, so it is a modal drawer with a scrim and owes the whole
 *  `useModalDrawer` contract — the bell's drawer's, reused.
 *  Portalled to `<body>` either way: `.hud-topbar` is a `backdrop-filter` stacking context the pane
 *  paints over (#752, #987).
 */
import { MessageSquare } from "lucide-react";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";

import { useConfig } from "../../app/config";
import { ChunkErrorBoundary } from "../../app/ChunkErrorBoundary";
import { lazyWithReload } from "../../app/lazyWithReload";
import { SCREEN_SHOWN_EVENT } from "../../app/screenControl";
import { HQ_PATH, hqConversationPath } from "../../lib/routes";
import { coerceRecentWindowDays } from "../../lib/recentWindow";
import { useT } from "../../lib/i18n/useT";
import { useModalDrawer } from "../pulse/useModalDrawer";
import { ASK_DRAWER_MQ, useAskPanel } from "./askPanel";
import { UNREAD_POLL_MS, useAskUnread } from "./askUnreadStore";
import { NeedsYouDetailsDialog } from "./NeedsYouDetailsDialog";
import { needsYouIds } from "./needsYouLabels";
import { useNeedsYou } from "./useNeedsYou";
import s from "./AskSidebar.module.css";
import bell from "../pulse/NotificationBell.module.css";

/** The shell's own mobile line (`useIsMobile`, docs/design.md §5), not the bell's 640px: between
 *  641 and 800px a 440px panel covers most of the page, so there it is a modal drawer too. */

export { UNREAD_POLL_MS };

/** The console loads on the first open, not at boot (#2614 L1): its code stays off the boot
 *  path. A stale chunk after a deploy reloads once (`lazyWithReload`); a second failure shows the
 *  reload notice inside the panel. The toggle starts the fetch on hover or focus, so it is
 *  usually there by the click; a failed early fetch is the lazy load's to report. */
const loadConsole = () => import("./AskConsole").then((m) => ({ default: m.AskConsole }));
const AskConsole = lazyWithReload(loadConsole, "ask-console");
const preloadConsole = () => {
  loadConsole().catch(() => undefined);
};

/** Rendered beside the console inside its Suspense boundary, so its effect runs once the
 *  console has mounted: the focus the panel gives on open waits for it. */
function ConsoleReady({ onReady }: { onReady: () => void }) {
  useEffect(onReady, [onReady]);
  return null;
}

/** The corner icon, beside the bell. Keeps its place on a phone, as the bell does. A dot marks an
 *  unseen update from a session Ask follows — the label says so too, never the dot alone. */
export function AskToggle({ unreadPollMs = UNREAD_POLL_MS }: { unreadPollMs?: number } = {}) {
  const t = useT();
  const { open, toggle, triggerRef } = useAskPanel();
  const unread = useAskUnread(unreadPollMs);
  return (
    <div className={bell.wrap} data-topbar-keep="">
      <button
        ref={triggerRef}
        type="button"
        className={`${bell.btn} ${open ? bell.btnOn : ""}`}
        onClick={toggle}
        onPointerEnter={preloadConsole}
        onFocus={preloadConsole}
        aria-expanded={open}
        aria-controls="ask-sidebar"
        aria-label={unread ? t("hqConsole.toggle.labelUnread") : t("hqConsole.toggle.label")}
        title={unread ? t("hqConsole.toggle.titleUnread") : t("hqConsole.toggle.label")}
        data-testid="ask-toggle"
      >
        <MessageSquare size={18} aria-hidden="true" />
        {unread ? <span className={s.dot} aria-hidden="true" data-testid="ask-unread-dot" /> : null}
      </button>
    </div>
  );
}

/** NEEDS YOU membership, read only while mounted — i.e. while the panel is open. */
function NeedsYouFeed({
  onMembership,
  refreshRef,
}: {
  onMembership: (ids: Set<string> | undefined) => void;
  refreshRef: { current: () => void };
}) {
  const cfg = useConfig();
  const windowDays = coerceRecentWindowDays(cfg?.pulse?.window_days);
  const { state, membership, refresh } = useNeedsYou(windowDays, "", "");
  const ids = membership?.ids ?? needsYouIds(state.data?.rows);
  useEffect(() => {
    onMembership(ids);
    // `ids` is a fresh Set per render; the payload objects are what change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membership, state.data]);
  useEffect(() => {
    refreshRef.current = () => void refresh();
  }, [refresh, refreshRef]);
  return null;
}

export function AskSidebar() {
  const t = useT();
  const { open, close, triggerRef } = useAskPanel();
  const cfg = useConfig();
  const configured = cfg?.pulse?.configured ?? false;

  // Mounted on the first open and never again unmounted (module note).
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  const [drawer, setDrawer] = useState(
    () => window.matchMedia?.(ASK_DRAWER_MQ).matches ?? false,
  );
  useEffect(() => {
    const mq = window.matchMedia?.(ASK_DRAWER_MQ);
    if (!mq) return;
    const on = () => setDrawer(mq.matches);
    mq.addEventListener("change", on);
    // A resize between the first render's read and this subscription fires no event we hear.
    on();
    return () => mq.removeEventListener("change", on);
  }, []);

  const panelRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useModalDrawer({
    active: open && drawer,
    panelRef,
    initialFocusRef: closeRef,
    triggerRef,
    onClose: close,
  });

  // Desktop: the question box takes focus on open; Escape inside the panel closes it and hands
  // focus back to the icon. Not on outside clicks — the operator works beside it.
  const [ready, setReady] = useState(false);
  const onReady = useCallback(() => setReady(true), []);
  useEffect(() => {
    if (!open || drawer || !ready) return;
    panelRef.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus();
  }, [open, drawer, ready]);
  // Phone: the drawer focuses Close when it opens. On the first open the console may arrive
  // after that, so Close takes the focus when it does, unless the operator already moved it.
  useEffect(() => {
    if (!ready || !open || !drawer) return;
    const panel = panelRef.current;
    if (panel && panel.contains(document.activeElement) && document.activeElement !== panel) return;
    closeRef.current?.focus();
    // Only the console's arrival: a later open is the drawer's own focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (drawer || e.key !== "Escape" || e.defaultPrevented) return;
      // An Escape that ends an IME composition is the composition's own (#2076).
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      // A dialog the console portals to <body> (Delete's confirm) still bubbles its keys through
      // here in React's tree: its Escape is the dialog's own, never "close HQ".
      if (!panelRef.current?.contains(e.target as Node)) return;
      e.preventDefault();
      close();
      triggerRef.current?.focus();
    },
    [drawer, close, triggerRef],
  );

  /** On a phone the drawer covers the page, so FOLLOWING a link from Ask — "Jump in", "Open
   *  mission", or the details dialog's "Open session" — closes it: the operator came to see that
   *  page. Closing is not discarding; the conversation is still there on reopen. On desktop the
   *  panel stays open beside the page. */
  const closeOnFollow = useCallback(
    (e: React.MouseEvent) => {
      if (drawer && (e.target as Element).closest?.("a[href]")) close();
    },
    [drawer, close],
  );

  // The same when HQ itself put something on screen (#2102): the drawer gives way to it.
  useEffect(() => {
    if (!open || !drawer) return;
    window.addEventListener(SCREEN_SHOWN_EVENT, close);
    return () => window.removeEventListener(SCREEN_SHOWN_EVENT, close);
  }, [open, drawer, close]);

  // Open as page (#1776): the conversation on screen on HQ's page, or the page itself from the
  // empty thread — nothing is minted. The panel closes: the page is now the one console.
  const navigate = useNavigate();
  const openPage = useCallback(
    (id: string | null) => {
      close();
      navigate(id ? hqConversationPath(id) : HQ_PATH);
    },
    [close, navigate],
  );

  const [needsYou, setNeedsYou] = useState<Set<string> | undefined>();
  const refreshNeedsYou = useRef<() => void>(() => undefined);
  const [details, setDetails] = useState<string | null>(null);

  if (!mounted) return null;
  return createPortal(
    <>
      {open && drawer ? (
        <button
          type="button"
          className={s.scrim}
          aria-label={t("hqConsole.sidebar.dismiss")}
          tabIndex={-1}
          onClick={close}
        />
      ) : null}
      <aside
        id="ask-sidebar"
        ref={panelRef}
        className={`${s.panel} ${open ? s.open : ""}`}
        role={drawer ? "dialog" : "complementary"}
        aria-modal={open && drawer ? true : undefined}
        aria-label={t("hqConsole.sidebar.label")}
        aria-hidden={open ? undefined : true}
        inert={!open}
        onKeyDown={onKeyDown}
        onClick={closeOnFollow}
        data-testid="ask-sidebar"
        data-open={open ? "true" : "false"}
      >
        {open ? (
          <NeedsYouFeed
            onMembership={setNeedsYou}
            refreshRef={refreshNeedsYou}
          />
        ) : null}
        <ChunkErrorBoundary>
          <Suspense fallback={null}>
            <ConsoleReady onReady={onReady} />
            <AskConsole
              configured={configured}
              visible={open}
              needsYou={needsYou}
              onDetails={setDetails}
              onClose={() => {
                close();
                triggerRef.current?.focus();
              }}
              closeRef={closeRef}
              onOpenPage={openPage}
            />
          </Suspense>
        </ChunkErrorBoundary>
      </aside>
      {details ? (
        // The dialog portals itself to <body>, so a DOM test from the aside never sees its Open
        // session link — but React events bubble through the React tree, so this wrapper does
        // (Hermes on #1296). `display: contents` keeps it out of layout.
        <div className={s.contents} onClick={closeOnFollow}>
        <NeedsYouDetailsDialog
          key={details}
          sessionId={details}
          // Close only THIS dialog: a completion that lands later must never close a newer one.
          onClose={() => setDetails((cur) => (cur === details ? null : cur))}
          onChanged={() => refreshNeedsYou.current()}
        />
        </div>
      ) : null}
    </>,
    document.body,
  );
}
