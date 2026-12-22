import { ArrowRight, Braces, Copy, Download, FileText, GitCompare, PencilLine, Unlink, UserRound, WifiOff, Workflow } from "lucide-react";
import { Suspense, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  applyModeWord,
  detachedLine,
  itemPath,
  kindLabel,
  kindNoun,
  proposalWord,
  sharedState,
  type LibraryKind,
  type SharedItem,
} from "../../lib/librarySharing";
import { shortTime } from "../../lib/federation";
import { settingsPath } from "../../routes/settingsTabs";
import { Led } from "../hud/Meters";
import { PeerBadge } from "../federation/PeerBadge";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import { useExportEntry } from "../share/useLibraryShare";
import { RowMenu, type RowMenuEntry } from "../sidebar/RowMenu";
import btn from "../ui/actionButton.module.css";
import lib from "../library/library.module.css";
import own from "./librarySharing.module.css";
import { LocalCopyError, makeLocalCopy } from "./localCopy";
import { ProposeChange, UpdateReview } from "./lazySheets";
import { useLibraryShared } from "./useLibraryShared";

function message(e: unknown, fallback: Said): Said {
  if (e instanceof LocalCopyError) return e.reason;
  return e instanceof Error && e.message ? e.message : fallback;
}

/** Library › Skills / Playbooks / Specialists / Templates / Variables › **Shared with me**
 *  (#2128, board 2): the live copies paired instances share with this one, one card each.
 *
 *  A shared copy is a dashed card with the neutral *shared by <peer>* badge (an origin, never a
 *  status colour). Status colour means state only: amber for an update waiting (its one primary
 *  action is **Review update**), grey for an owner offline, green for in sync. A detached copy
 *  carries a neutral *no longer shared* stamp. The ⋯ menu holds Open, **Make a local copy** (not
 *  for a variable, #2128 P4b: a secret's value can't be copied, and a shared variable is used
 *  as it is),
 *  Export as file, **Propose a change…** on an Edit share (#2128 P3: the change goes to the
 *  owner, the copy stays as it is) and **Stop syncing**. */
export function SharedWithMe({ kind }: { kind: LibraryKind }) {
  const t = useT();
  const navigate = useNavigate();
  const shared = useLibraryShared();
  const exporter = useExportEntry(kind);
  const [reviewing, setReviewing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [stopping, setStopping] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [proposing, setProposing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [notice, setNotice] = useState<Said | null>(null);

  // Whether this process serves federation: only it can apply an update.
  const owner = shared.data?.owner !== false;

  const rows = (shared.data?.shared ?? []).filter((s) => s.kind === kind);
  const waiting = rows.filter((s) => s.state === "shared" && s.update).length;
  const noun = kindNoun(kind);

  const copy = async (item: SharedItem) => {
    if (!item.local_id || busy) return;
    setBusy(item.grant_id);
    setError(null);
    setNotice(null);
    try {
      const made = await makeLocalCopy(kind, item.local_id);
      navigate(itemPath(kind, made));
    } catch (e) {
      setError(keep("librarySharing.withMe.copyFailed", { reason: message(e, keep("librarySharing.withMe.tryAgain")) }));
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    if (!stopping || busy) return;
    const item = stopping.item;
    setBusy(item.grant_id);
    setError(null);
    try {
      await api.stopLibrarySync(item.peer_id, item.grant_id);
      setNotice(keep("librarySharing.withMe.stopped", { title: item.title, noun }));
    } catch (e) {
      setError(e instanceof ApiError && e.message ? e.message : keep("librarySharing.common.stopFailed"));
    } finally {
      setStopping(null);
      setBusy(null);
      void shared.reload();
    }
  };

  const menu = (item: SharedItem): RowMenuEntry[] => {
    const entries: RowMenuEntry[] = [];
    if (item.local_id) {
      const id = item.local_id;
      entries.push({
        key: "open",
        label: t("librarySharing.withMe.open", { noun }),
        icon: <ArrowRight size={16} aria-hidden />,
        onSelect: () => navigate(itemPath(kind, id)),
      });
      if (kind !== "variable")
        entries.push({
          key: "copy",
          label: t("librarySharing.withMe.menu.copy"),
          hint:
            item.state === "shared"
              ? t("librarySharing.withMe.menu.copyHintShared", { peer: item.peer_name })
              : t("librarySharing.withMe.menu.copyHint"),
          icon: <Copy size={16} aria-hidden />,
          disabled: busy !== null,
          onSelect: () => void copy(item),
          data: { "data-testid": "shared-copy" },
        });
      entries.push({
        key: "export",
        label: t("librarySharing.withMe.menu.export"),
        icon: <Download size={16} aria-hidden />,
        onSelect: () => exporter.open(id),
      });
    }
    // An Edit share (#2128 P3): the copy stays read-only here; a change goes to its owner.
    const waitingChange = item.proposal?.state === "sending" || item.proposal?.state === "pending";
    if (item.state === "shared" && item.level === "edit" && item.local_id && !item.update)
      entries.push({
        key: "propose",
        label: t("librarySharing.common.propose"),
        hint: waitingChange
          ? t("librarySharing.withMe.menu.proposeWaiting", { peer: item.peer_name })
          : t("librarySharing.withMe.menu.proposeHint", { peer: item.peer_name }),
        icon: <PencilLine size={16} aria-hidden />,
        disabled: busy !== null || waitingChange,
        onSelect: () => {
          const from =
            document.querySelector<HTMLElement>(`[data-shared-menu="${item.grant_id}"]`) ?? document.body;
          setProposing({ item, from });
        },
        data: { "data-testid": "shared-propose" },
      });
    if (item.state === "shared")
      entries.push("separator", {
        key: "stop",
        label: t("librarySharing.common.stop"),
        hint: t("librarySharing.withMe.menu.stopHint"),
        icon: <Unlink size={16} aria-hidden />,
        disabled: busy !== null,
        onSelect: () => {
          const from =
            document.querySelector<HTMLElement>(`[data-shared-menu="${item.grant_id}"]`) ?? document.body;
          setStopping({ item, from });
        },
        data: { "data-testid": "shared-stop" },
      });
    return entries;
  };

  return (
    <section data-testid="shared-with-me" data-kind={kind}>
      <p className={lib.intro}>
        {kind === "variable"
          ? t("librarySharing.withMe.introVariable", { noun })
          : t("librarySharing.withMe.intro", { noun })}
      </p>
      {waiting > 0 && (
        <p className={own.waitLine} data-testid="shared-waiting">
          <Led tone="att" />
          {t("librarySharing.withMe.waiting", { count: waiting, n: String(waiting) })}
        </p>
      )}
      {shared.error && (
        <p role="alert" className={lib.error}>
          {said(t, shared.error)}
          {shared.data ? ` ${t("librarySharing.withMe.lastRead")}` : ""}
        </p>
      )}
      {error && (
        <p role="alert" className={lib.error}>
          {said(t, error)}
        </p>
      )}
      {notice && <p role="status">{said(t, notice)}</p>}
      {!shared.data && !shared.error && <p role="status">{t("librarySharing.withMe.loading")}</p>}
      {shared.data && rows.length === 0 && (
        <section className={own.empty} data-testid="shared-empty">
          <h2>{t("librarySharing.withMe.empty.title")}</h2>
          <p>{t("librarySharing.withMe.empty.body", { noun })}</p>
          <Link className={own.linkAction} to={settingsPath("peers")}>
            {t("librarySharing.common.openPeers")}
          </Link>
        </section>
      )}
      {rows.length > 0 && (
        <div className={own.grid} data-testid="shared-grid">
          {rows.map((item) => {
            const st = sharedState(item);
            const detached = st.kind === "detached";
            return (
              <article
                key={`${item.peer_id}/${item.grant_id}`}
                className={`${own.card} ${detached ? own.detachedCard : own.mirrorCard}`}
                data-testid="shared-card"
                data-state={st.kind}
              >
                <div className={own.cardTag}>
                  {kind === "playbook" ? (
                    <Workflow size={14} aria-hidden />
                  ) : kind === "specialist" ? (
                    <UserRound size={14} aria-hidden />
                  ) : kind === "variable" ? (
                    <Braces size={14} aria-hidden />
                  ) : (
                    <FileText size={14} aria-hidden />
                  )}
                  {kindLabel(kind)}
                </div>
                <h2 className={own.cardTitle}>{item.title || item.owner_item_id}</h2>
                {item.local_id && (
                  <p className={own.idLine}>
                    <code>{item.local_id}</code>
                  </p>
                )}
                <div className={own.prov}>
                  {detached ? (
                    <>
                      <span className={own.detachedStamp}>
                        <Unlink size={11} aria-hidden />
                        {t("librarySharing.withMe.detachedStamp")}
                      </span>
                      <span className={own.muted}>{t("librarySharing.withMe.from", { peer: item.peer_name })}</span>
                    </>
                  ) : (
                    <>
                      <span className={own.sharedBy}>{t("librarySharing.common.sharedBy")}</span>
                      <PeerBadge name={item.peer_name} />
                      <span className={own.useTag}>{item.level}</span>
                    </>
                  )}
                </div>
                <div className={`${own.cardState} ${st.kind === "waiting" || st.kind === "first" ? own.cardStateWait : ""}`}>
                  {st.kind === "offline" ? <WifiOff size={14} aria-hidden /> : st.led && <Led tone={st.led} />}
                  <span data-testid="shared-state">
                    {rich(
                      detached
                        ? t("librarySharing.withMe.state.detached", protect({ line: detachedLine(item) }))
                        : st.kind === "waiting"
                          ? t("librarySharing.withMe.state.waiting")
                          : st.kind === "first"
                            ? t("librarySharing.withMe.state.first")
                            : st.kind === "offline"
                              ? t("librarySharing.withMe.state.offline", protect({ peer: item.peer_name }))
                              : st.kind === "in_sync"
                                ? item.checked_at
                                  ? t(
                                      "librarySharing.withMe.state.inSyncChecked",
                                      protect({
                                        peer: item.peer_name,
                                        mode: applyModeWord(item.apply_mode),
                                        when: shortTime(item.checked_at),
                                      }),
                                    )
                                  : t(
                                      "librarySharing.withMe.state.inSync",
                                      protect({ peer: item.peer_name, mode: applyModeWord(item.apply_mode) }),
                                    )
                                : st.kind === "turned_down"
                                  ? t("librarySharing.withMe.state.turnedDown", protect({ peer: item.peer_name }))
                                  : t("librarySharing.withMe.state.getting", protect({ peer: item.peer_name })),
                      [(s) => <b>{s}</b>],
                    )}
                  </span>
                </div>
                {!detached && proposalWord(item.proposal, item.peer_name) && (
                  <p className={own.proposalLine} data-testid="shared-proposal" data-state={item.proposal?.state}>
                    {proposalWord(item.proposal, item.peer_name)}
                  </p>
                )}
                <div className={own.cardActions}>
                  {!detached && item.update ? (
                    <button
                      type="button"
                      className={`${btn.primary} ${btn.compact}`}
                      data-testid="shared-review"
                      onClick={(e) => setReviewing({ item, from: e.currentTarget })}
                    >
                      <GitCompare size={14} aria-hidden /> {t("librarySharing.common.reviewUpdate")}
                    </button>
                  ) : item.local_id ? (
                    <Link className={`${btn.ghost} ${btn.compact}`} to={itemPath(kind, item.local_id)}>
                      {t("librarySharing.withMe.open", { noun })} <ArrowRight size={14} aria-hidden />
                    </Link>
                  ) : null}
                  <span data-shared-menu={item.grant_id} className={own.menuSlot}>
                    <RowMenu
                      items={menu(item)}
                      title={item.title || item.owner_item_id}
                      sheetTitle={item.title || item.owner_item_id}
                      triggerLabel={t("librarySharing.withMe.moreActions", { title: item.title || item.owner_item_id })}
                      triggerClassName={`${btn.ghost} ${btn.compact} ${own.more}`}
                      triggerTestId="shared-more"
                    />
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {exporter.dialog}
      <Suspense fallback={null}>
        {reviewing && (
          <UpdateReview
            item={reviewing.item}
            owner={owner}
            returnFocusTo={reviewing.from}
            onClose={() => setReviewing(null)}
            onSettled={() => void shared.reload()}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {proposing && (
          <ProposeChange
            item={proposing.item}
            returnFocusTo={proposing.from}
            onClose={() => setProposing(null)}
            onSent={() => void shared.reload()}
          />
        )}
      </Suspense>
      {stopping && (
        <PlaybookDialog
          tag={t("librarySharing.common.stop")}
          title={t("librarySharing.common.stopTitle", { title: stopping.item.title || stopping.item.owner_item_id })}
          danger
          busy={busy !== null}
          returnFocusTo={stopping.from}
          confirmLabel={t("librarySharing.common.stop")}
          onCancel={() => setStopping(null)}
          onConfirm={() => void stop()}
        >
          <p>{t("librarySharing.common.stopBody", { noun, peer: stopping.item.peer_name })}</p>
        </PlaybookDialog>
      )}
    </section>
  );
}
