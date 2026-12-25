/** HQ's page (#1776): the conversation list beside the open thread, with a link to each.
 *
 *  The operator asked for a full page a link posted elsewhere can jump straight into (#1746 D12),
 *  not only the sidebar. `/hq` is home; `/hq/c/<id>` opens a conversation. The thread is the
 *  same `AskConsole` the sidebar hosts, driven through its CONTROLLED selection: the route's id is
 *  the conversation on screen, and the console reports what it did (`created`, `opened`,
 *  `deleted`, `missing`) so the page keeps the URL true —
 *
 *  - the FIRST send of a new conversation replaces `/hq` with `/hq/c/<id>`, so Back never returns
 *    to an empty draft;
 *  - a pick in the list pushes; Back/Forward move between conversations;
 *  - deleting the one on screen replaces it with `/hq`;
 *  - an id the server does not have — unknown, expired, deleted — and one that is not an id at all
 *    render ONE "isn't here" state. A malformed id asks the server nothing (`ASK_CID_RE`).
 *
 *  **One route element** for `/hq` and `/hq/*` (App.tsx), so the console survives the first send's
 *  `/hq` → `/hq/c/<id>`. **One console per conversation:** the shell closes the sidebar on `/hq*`
 *  and its corner icon brings the operator to this composer instead (`HQ_FOCUS_COMPOSER_EVENT`);
 *  a turn the hidden sidebar is still streaming shows here as pending, and the console's Send
 *  waits for it (`busy`).
 *
 *  **Home (#2850).** `/hq` with no conversation is HQ's empty thread laid out as a start page
 *  (`HqHome`): the greeting, the composer, what needs you, suggestions, quota left. It is the same
 *  mounted console, so the first send only moves the composer; drafts, files and a running turn
 *  survive. On a phone it is home too: ‹ back from a conversation returns here.
 *
 *  **The list** (`HqConversationSide`) is a sidebar, collapsed until opened, and a drawer on a
 *  phone. Its rows are the shared store's (`askConversationsStore`): the HQ sidebar's switcher and
 *  this list show the same ones, under the same generation guard.
 *
 *  **Notifications** (#2146, was Dispatches #1837): its own view at `/hq/d` (or `/hq/d/<id>` scrolled
 *  to one bundle and marked LINKED), a full page in place of the list and the thread. The console
 *  stays mounted, hidden, behind it. There is no in-page view strip: HQ's views are switched from
 *  the top bar's HQ sub-menu (a bottom sheet on a phone). */
import { Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { useConfig } from "../../app/config";
import { useT } from "../../lib/i18n/useT";
import { HQ_PATH, hqConversationPath } from "../../lib/routes";
import { settingsPath } from "../../routes/settingsTabs";
import { useIsMobile } from "../../lib/useIsMobile";
import { AskConsole } from "../ask/AskConsole";
import { pageTouched, refreshConversations } from "../ask/askConversationsStore";
import { HQ_FOCUS_COMPOSER_EVENT, takeHqComposerFocus } from "../ask/askPanel";
import { HqConversationSide } from "./HqConversationList";
import { HqHomeGreeting, HqHomeNeeds, HqHomeQuota, HqHomeSetup } from "./HqHome";
import { useHqList } from "./hqListStore";
import { hqTarget } from "./hqRoute";
import { NotificationsView } from "./NotificationsView";
import s from "./HqPage.module.css";

export default function HqPage() {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const cfg = useConfig();
  const configured = cfg?.pulse?.configured ?? false;
  /** Not read yet: nothing on the page may say HQ is not set up. */
  const settling = cfg === null;
  const listOpen = useHqList().docked;
  // Not until the config has been read: an install that is set up never flashes the set-up state.
  const blocked = cfg?.ai_review?.egress_allowed === false;
  const needsSetup = !settling && (!configured || blocked);

  const target = hqTarget(location.pathname);
  const onDispatches = target.kind === "dispatches";
  const routeId = target.kind === "conversation" ? target.id : null;
  /** The id the server said it does not have. Cleared as soon as the route names another. */
  const [missingId, setMissingId] = useState<string | null>(null);
  const missing = target.kind === "nothing" || (routeId !== null && routeId === missingId);
  const conversationId = missing ? null : routeId;
  /** A message another screen handed to HQ (#2152, `hqSeedState`): sent by the console once, in
   *  a new conversation. Keyed on the navigation, so a reload or Back never sends it again (the
   *  first send replaces this entry with the conversation's own URL). */
  const handed = (location.state as { hqSeed?: { text?: unknown; mission?: unknown } } | null)
    ?.hqSeed;
  const seed = useMemo(
    () =>
      handed && typeof handed.text === "string" && handed.text.trim() && routeId === null
        ? {
            key: location.key,
            text: handed.text,
            ...(typeof handed.mission === "string" ? { mission: handed.mission } : {}),
          }
        : null,
    [handed, routeId, location.key],
  );

  useEffect(() => {
    void refreshConversations();
  }, []);
  // The kept sidebar re-reads on reopening once the page has been used (`pageTouched`): on every
  // route change here, and on leaving — the sidebar can only reopen once the page is gone.
  useEffect(() => {
    pageTouched();
  }, [location.key]);
  useEffect(() => () => pageTouched(), []);

  const onChange = useCallback(
    (id: string | null, why: "created" | "opened" | "deleted" | "missing") => {
      if (why === "created" && id) navigate(hqConversationPath(id), { replace: true });
      else if (why === "opened" && id) navigate(hqConversationPath(id));
      else if (why === "deleted") navigate(HQ_PATH, { replace: true });
      else if (why === "missing" && id) setMissingId(id);
    },
    [navigate],
  );

  const showThread = !onDispatches;

  // The corner icon on this page (#1776): to the composer.
  const pageRef = useRef<HTMLDivElement | null>(null);
  const [focusAsked, setFocusAsked] = useState(0);
  useEffect(() => {
    const on = () => {
      if (!takeHqComposerFocus()) return;
      // Notifications are read only: the composer is a new conversation's.
      if (onDispatches) navigate(HQ_PATH);
      setFocusAsked((n) => n + 1);
    };
    on(); // a tap that landed while this page was still loading
    window.addEventListener(HQ_FOCUS_COMPOSER_EVENT, on);
    return () => window.removeEventListener(HQ_FOCUS_COMPOSER_EVENT, on);
  }, [onDispatches, navigate]);
  useEffect(() => {
    if (!focusAsked) return;
    pageRef.current?.querySelector<HTMLTextAreaElement>("[data-hq-thread] textarea")?.focus();
  }, [focusAsked, showThread]);

  // Arriving on home puts the cursor in the field, where a keyboard is at hand; on a phone it
  // would raise the on-screen one over the page.
  const atHome = target.kind === "list" && !needsSetup && cfg !== null;
  useEffect(() => {
    if (!atHome || isMobile) return;
    const now = document.activeElement;
    if (now && now !== document.body && !pageRef.current?.contains(now)) return;
    pageRef.current?.querySelector<HTMLTextAreaElement>("[data-hq-thread] textarea")?.focus();
  }, [atHome, isMobile, location.key]);

  const back = isMobile && target.kind !== "list" ? () => navigate(HQ_PATH) : undefined;

  return (
    <div className={s.frame} ref={pageRef} data-testid="hq-page">
      <div className={onDispatches ? s.solo : `${s.page} ${listOpen ? s.pageListOpen : ""}`}>
      {onDispatches ? null : (
        <HqConversationSide
          isMobile={isMobile}
          conversationId={conversationId}
          configured={configured || settling}
        />
      )}
      {target.kind === "dispatches" ? (
        <NotificationsView
          linkedId={target.id}
          malformed={target.malformed}
          openKey={location.key}
          configured={configured || settling}
        />
      ) : null}
      {missing && showThread ? (
        <section className={s.missing} aria-labelledby="hq-missing-title" data-testid="hq-missing">
          {back ? (
            <button type="button" className={s.backLink} onClick={back} data-testid="hq-missing-back">
              {t("hqPage.missing.back")}
            </button>
          ) : null}
          <h2 id="hq-missing-title" className={s.missingTitle}>
            {t("hqPage.missing.title")}
          </h2>
          <p className={s.missingText}>
            {t("hqPage.missing.text")}
          </p>
          <Link className={s.newBtn} to={HQ_PATH}>
            <Plus size={16} aria-hidden="true" />
            {t("hqPage.list.new")}
          </Link>
        </section>
      ) : null}
      {/* Always mounted (module note); hidden — and inert — while Notifications or the missing
          state is what this screen shows. */}
      <div
        className={s.thread}
        hidden={!showThread || missing}
        data-hq-thread=""
        data-testid="hq-thread"
      >
        <AskConsole
          chrome="page"
          configured={configured}
          settling={settling}
          visible={showThread && !missing}
          conversationId={conversationId}
          onConversationChange={onChange}
          onBack={back}
          seed={seed}
          model={cfg?.hq_model ? { name: cfg.hq_model, to: settingsPath("ai-endpoint") } : null}
          home={{
            greeting: <HqHomeGreeting />,
            needs: <HqHomeNeeds />,
            foot: <HqHomeQuota />,
            setup: needsSetup ? <HqHomeSetup blocked={configured && blocked} /> : null,
          }}
        />
      </div>
      </div>
    </div>
  );
}
