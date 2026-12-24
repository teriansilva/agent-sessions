/** HQ's page (#1776): the conversation list beside the open thread, with a link to each.
 *
 *  The operator asked for a full page a link posted elsewhere can jump straight into (#1746 D12),
 *  not only the sidebar. `/hq` lists the conversations; `/hq/c/<id>` opens one. The thread is the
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
 *  **Phone (≤800px): master/detail.** `/hq` is the list; a conversation, or New conversation, is
 *  the thread full screen with ‹ back. The console stays mounted (hidden) under the list, so going
 *  back to the list never drops a turn this page is watching.
 *
 *  The list is the shared store's (`askConversationsStore`): the sidebar's switcher and this column
 *  show the same rows, under the same generation guard. Search filters the loaded titles here, in
 *  the browser.
 *
 *  **Notifications** (#2146, was Dispatches #1837): its own view at `/hq/d` (or `/hq/d/<id>` scrolled
 *  to one bundle and marked LINKED), a full page in place of the list and the thread. The console
 *  stays mounted, hidden, behind it. There is no in-page view strip: HQ's views are switched from
 *  the top bar's HQ sub-menu (a bottom sheet on a phone). */
import { Plus, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";

import { useConfig } from "../../app/config";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { HQ_PATH, hqConversationPath } from "../../lib/routes";
import { settingsPath } from "../../routes/settingsTabs";
import { useIsMobile } from "../../lib/useIsMobile";
import { AskConsole } from "../ask/AskConsole";
import {
  pageTouched,
  refreshConversations,
  useAskConversations,
} from "../ask/askConversationsStore";
import { HQ_FOCUS_COMPOSER_EVENT, takeHqComposerFocus } from "../ask/askPanel";
import { hqTarget } from "./hqRoute";
import { NotificationsView } from "./NotificationsView";
import { HqTasksStrip } from "./tasks/HqTasksStrip";
import { MESSENGER, messengerOf } from "../ask/messenger";
import s from "./HqPage.module.css";

function when(t: (id: string, values?: Record<string, unknown>) => string, ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return t("hqPage.list.today", { time });
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

export default function HqPage() {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const cfg = useConfig();
  const configured = cfg?.pulse?.configured ?? false;
  const conversations = useAskConversations();
  const [query, setQuery] = useState("");

  const target = hqTarget(location.pathname);
  const onDispatches = target.kind === "dispatches";
  const routeId = target.kind === "conversation" ? target.id : null;
  /** The id the server said it does not have. Cleared as soon as the route names another. */
  const [missingId, setMissingId] = useState<string | null>(null);
  const missing = target.kind === "nothing" || (routeId !== null && routeId === missingId);
  const conversationId = missing ? null : routeId;
  /** New conversation on a phone: the thread, before it has an id. */
  const composing = Boolean((location.state as { hqCompose?: boolean } | null)?.hqCompose);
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

  const showThread = !onDispatches && (!isMobile || target.kind !== "list" || composing);
  const showList = !onDispatches && (!isMobile || !showThread);

  // The corner icon on this page (#1776): to the composer, opening the thread first on a phone.
  const pageRef = useRef<HTMLDivElement | null>(null);
  const [focusAsked, setFocusAsked] = useState(0);
  useEffect(() => {
    const on = () => {
      if (!takeHqComposerFocus()) return;
      // Notifications are read only: the composer is a new conversation's.
      if ((isMobile && !showThread) || onDispatches) navigate(HQ_PATH, { state: { hqCompose: true } });
      setFocusAsked((n) => n + 1);
    };
    on(); // a tap that landed while this page was still loading
    window.addEventListener(HQ_FOCUS_COMPOSER_EVENT, on);
    return () => window.removeEventListener(HQ_FOCUS_COMPOSER_EVENT, on);
  }, [isMobile, showThread, onDispatches, navigate]);
  useEffect(() => {
    if (!focusAsked) return;
    pageRef.current?.querySelector<HTMLTextAreaElement>("[data-hq-thread] textarea")?.focus();
  }, [focusAsked, showThread]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = conversations ?? [];
    return q ? all.filter((c) => (c.title || "").toLowerCase().includes(q)) : all;
  }, [conversations, query]);

  const back = isMobile ? () => navigate(HQ_PATH) : undefined;

  return (
    <div className={s.frame} ref={pageRef} data-testid="hq-page">
      <div className={onDispatches ? s.solo : s.page}>
      {showList ? (
        <nav className={s.list} aria-label={t("hqPage.list.label")} data-testid="hq-list">
          <div className={s.listHead}>
            <h1 className={s.title}>{t("hqPage.list.title")}</h1>
            <Link
              className={s.newBtn}
              to={HQ_PATH}
              state={{ hqCompose: true }}
              // Same path as the list: React Router would REPLACE it, and on a phone Back from the
              // new thread must return to the list. A push, there.
              replace={isMobile ? false : undefined}
              data-testid="hq-new"
            >
              <Plus size={16} aria-hidden="true" />
              {t("hqPage.list.new")}
            </Link>
          </div>
          {!configured ? (
            <p className={s.note} data-testid="hq-not-set-up">
              {rich(t("hqPage.list.notSetUp"), [(x) => <Link to={settingsPath("ai-endpoint")}>{x}</Link>])}
            </p>
          ) : null}
          <label className={s.search}>
            <Search size={15} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("hqPage.list.search")}
              aria-label={t("hqPage.list.search")}
              data-testid="hq-search"
            />
          </label>
          {/* HQ's tasks (#2103): what runs and waits across every conversation, above the list. */}
          <HqTasksStrip host="page" />
          {conversations !== null && conversations.length === 0 ? (
            <p className={s.empty} data-testid="hq-list-empty">
              {t("hqPage.list.empty")}
            </p>
          ) : conversations !== null && rows.length === 0 ? (
            <p className={s.empty} data-testid="hq-search-empty">
              {t("hqPage.list.noMatch", { query: query.trim() })}
            </p>
          ) : (
            <ul className={s.rows}>
              {rows.map((c) => {
                const cur = c.id === conversationId;
                const ch = messengerOf(c.channel);
                return (
                  <li key={c.id}>
                    <Link
                      className={`${s.row} ${cur ? s.rowCur : ""}`}
                      to={hqConversationPath(c.id)}
                      aria-current={cur ? "page" : undefined}
                      data-testid="hq-list-item"
                    >
                      <span className={s.rowTitle}>{c.title || t("hqPage.list.untitled")}</span>
                      <span className={s.rowMeta}>
                        {c.started_by_hq ? (
                          <span className={s.rowStarted} data-testid="hq-list-started">
                            {t("hqPage.list.startedByHq")}
                          </span>
                        ) : null}
                        {c.unread ? (
                          <span className={s.dot} aria-label={t("hqPage.list.newUpdates")} role="img" />
                        ) : null}
                        {ch ? <span data-testid="hq-list-channel">{MESSENGER[ch]} ·</span> : null}
                        {when(t, c.updated_at)}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>
      ) : null}
      {target.kind === "dispatches" ? (
        <NotificationsView
          linkedId={target.id}
          malformed={target.malformed}
          openKey={location.key}
          configured={configured}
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
          <Link className={s.newBtn} to={HQ_PATH} state={{ hqCompose: true }}>
            <Plus size={16} aria-hidden="true" />
            {t("hqPage.list.new")}
          </Link>
        </section>
      ) : null}
      {/* Always mounted (module note); hidden — and inert — while the list or the missing state
          is what this screen shows. */}
      <div
        className={s.thread}
        hidden={!showThread || missing}
        data-hq-thread=""
        data-testid="hq-thread"
      >
        <AskConsole
          chrome="page"
          configured={configured}
          visible={showThread && !missing}
          conversationId={conversationId}
          onConversationChange={onChange}
          onBack={back}
          seed={seed}
        />
      </div>
      </div>
    </div>
  );
}
