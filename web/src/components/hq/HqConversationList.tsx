/** HQ's conversation list (#1776) and its two hosts since #2850: a sidebar above 800px, collapsed
 *  to a strip until it is opened, and a modal drawer at ≤800px, opened from the top bar.
 *
 *  The rows are the shared store's (`askConversationsStore`), under the same generation guard as
 *  the HQ sidebar's switcher. Search filters the loaded titles here, in the browser. Every button
 *  is a Nightjar plate (`ui/actionButton`, the cut corners; operator, 2026-12-23). */
import { PanelLeftClose, PanelLeftOpen, Plus, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";

import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { HQ_PATH, hqConversationPath } from "../../lib/routes";
import { settingsPath } from "../../routes/settingsTabs";
import { useAskConversations } from "../ask/askConversationsStore";
import { MESSENGER, messengerOf } from "../ask/messenger";
import { useModalDrawer } from "../pulse/useModalDrawer";
import { setHqListDocked, setHqListDrawer, useHqList } from "./hqListStore";
import { HqTasksStrip } from "./tasks/HqTasksStrip";
import s from "./HqPage.module.css";

function when(t: (id: string, values?: Record<string, unknown>) => string, ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return t("hqPage.list.today", { time });
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

interface ListProps {
  conversationId: string | null;
  configured: boolean;
}

/** The list for this viewport, or the strip that opens it. */
export function HqConversationSide({ isMobile, ...props }: ListProps & { isMobile: boolean }) {
  const { docked, drawer } = useHqList();
  if (isMobile) return drawer ? <Drawer {...props} /> : null;
  return docked ? <Docked {...props} /> : <Strip />;
}

/** Collapsed: open the list, start a conversation. An unseen update shows as a dot on the opener,
 *  and its name says so. */
function Strip() {
  const t = useT();
  const unread = (useAskConversations() ?? []).some((c) => c.unread);
  return (
    <div className={s.strip} data-testid="hq-list-strip">
      <button
        type="button"
        className={s.iconBtn}
        aria-label={unread ? t("hqPage.list.openUnread") : t("hqPage.list.open")}
        title={t("hqPage.list.open")}
        aria-expanded={false}
        onClick={() => setHqListDocked(true)}
        data-testid="hq-list-open"
      >
        <PanelLeftOpen size={18} aria-hidden="true" />
        {unread ? <span className={s.stripDot} data-testid="hq-list-open-dot" /> : null}
      </button>
      <Link
        className={s.iconBtn}
        to={HQ_PATH}
        aria-label={t("hqPage.list.new")}
        title={t("hqPage.list.new")}
        data-testid="hq-new"
      >
        <Plus size={18} aria-hidden="true" />
      </Link>
    </div>
  );
}

function Docked(props: ListProps) {
  return <List {...props} onClose={() => setHqListDocked(false)} />;
}

function Drawer(props: ListProps) {
  const t = useT();
  const location = useLocation();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // The top bar's button, which the shell owns: found when the drawer opens.
  const triggerRef = useRef<HTMLElement | null>(
    document.querySelector<HTMLElement>("[data-hq-list-toggle]"),
  );
  const close = useCallback(() => setHqListDrawer(false), []);
  useModalDrawer({ active: true, panelRef, initialFocusRef: closeRef, triggerRef, onClose: close });
  // A row or New conversation was followed. The key changes even when the path does not.
  const [openedAt] = useState(location.key);
  useEffect(() => {
    if (location.key !== openedAt) close();
  }, [location.key, openedAt, close]);
  useEffect(() => close, [close]); // leaving the page, or a resize to the sidebar, closes it
  return createPortal(
    <>
      <button
        type="button"
        className={s.scrim}
        aria-label={t("hqPage.list.close")}
        tabIndex={-1}
        onClick={close}
      />
      <div
        className={s.drawer}
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("hqPage.list.label")}
        data-testid="hq-list-drawer"
      >
        <List {...props} onClose={close} closeRef={closeRef} />
      </div>
    </>,
    document.body,
  );
}

function List({
  conversationId,
  configured,
  onClose,
  closeRef,
}: ListProps & { onClose: () => void; closeRef?: RefObject<HTMLButtonElement | null> }) {
  const t = useT();
  const conversations = useAskConversations();
  const [query, setQuery] = useState("");
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = conversations ?? [];
    return q ? all.filter((c) => (c.title || "").toLowerCase().includes(q)) : all;
  }, [conversations, query]);

  return (
    <nav className={s.list} aria-label={t("hqPage.list.label")} data-testid="hq-list">
      <div className={s.listHead}>
        <h2 className={s.title}>{t("hqPage.list.title")}</h2>
        <button
          ref={closeRef}
          type="button"
          className={s.iconBtn}
          aria-label={t("hqPage.list.close")}
          title={t("hqPage.list.close")}
          aria-expanded
          onClick={onClose}
          data-testid="hq-list-close"
        >
          <PanelLeftClose size={18} aria-hidden="true" />
        </button>
      </div>
      <Link className={s.newBtn} to={HQ_PATH} data-testid="hq-new">
        <Plus size={16} aria-hidden="true" />
        {t("hqPage.list.new")}
      </Link>
      {!configured ? (
        <p className={s.note} data-testid="hq-not-set-up">
          {rich(t("hqPage.list.notSetUp"), [
            (x) => <Link to={settingsPath("ai-endpoint")}>{x}</Link>,
          ])}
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
  );
}
