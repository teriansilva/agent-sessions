import { ArrowRight, Braces, Copy, Download, FileText, GitCompare, PencilLine, Unlink, UserRound, WifiOff, Workflow } from "lucide-react";
import { Suspense, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ApiError, api } from "../../lib/api";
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
import { makeLocalCopy } from "./localCopy";
import { ProposeChange, UpdateReview } from "./lazySheets";
import { useLibraryShared } from "./useLibraryShared";

function message(e: unknown, fallback: string): string {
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
  const navigate = useNavigate();
  const shared = useLibraryShared();
  const exporter = useExportEntry(kind);
  const [reviewing, setReviewing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [stopping, setStopping] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [proposing, setProposing] = useState<{ item: SharedItem; from: HTMLElement } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
      setError(`Couldn’t make a local copy: ${message(e, "try again")}`);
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
      setNotice(`Stopped syncing ${item.title}. Your copy stays as an ordinary ${noun}.`);
    } catch (e) {
      setError(e instanceof ApiError && e.message ? e.message : "Couldn’t stop syncing it.");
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
        label: `Open ${noun}`,
        icon: <ArrowRight size={16} aria-hidden />,
        onSelect: () => navigate(itemPath(kind, id)),
      });
      if (kind !== "variable")
        entries.push({
          key: "copy",
          label: "Make a local copy",
          hint:
            item.state === "shared"
              ? `An editable copy that no longer follows ${item.peer_name}`
              : "Another editable copy",
          icon: <Copy size={16} aria-hidden />,
          disabled: busy !== null,
          onSelect: () => void copy(item),
          data: { "data-testid": "shared-copy" },
        });
      entries.push({
        key: "export",
        label: "Export as file",
        icon: <Download size={16} aria-hidden />,
        onSelect: () => exporter.open(id),
      });
    }
    // An Edit share (#2128 P3): the copy stays read-only here; a change goes to its owner.
    const waitingChange = item.proposal?.state === "sending" || item.proposal?.state === "pending";
    if (item.state === "shared" && item.level === "edit" && item.local_id && !item.update)
      entries.push({
        key: "propose",
        label: "Propose a change…",
        hint: waitingChange
          ? `Your last change still waits for ${item.peer_name}`
          : `${item.peer_name} reviews it before anything changes`,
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
        label: "Stop syncing",
        hint: "Keeps this copy as yours, marked no longer shared",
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
        Live copies that paired instances share with you. They follow the owner’s changes, and you
        review each update before your agents see it. Use them like your own {noun}s;{" "}
        {kind === "variable"
          ? "a shared secret arrives without its value, and you set your own."
          : "to change one, make a local copy."}
      </p>
      {waiting > 0 && (
        <p className={own.waitLine} data-testid="shared-waiting">
          <Led tone="att" />
          {waiting} {waiting === 1 ? "update" : "updates"} waiting for your review
        </p>
      )}
      {shared.error && (
        <p role="alert" className={lib.error}>
          {shared.error}
          {shared.data ? " Showing the last successful read." : ""}
        </p>
      )}
      {error && (
        <p role="alert" className={lib.error}>
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {!shared.data && !shared.error && <p role="status">Loading what peers share…</p>}
      {shared.data && rows.length === 0 && (
        <section className={own.empty} data-testid="shared-empty">
          <h2>Nothing shared with you yet</h2>
          <p>
            When a paired instance shares a {noun} with you, it shows up here and stays in sync with
            theirs. Nothing arrives without a pairing you approved.
          </p>
          <Link className={own.linkAction} to={settingsPath("peers")}>
            Open Settings → Peers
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
                        no longer shared
                      </span>
                      <span className={own.muted}>from {item.peer_name}</span>
                    </>
                  ) : (
                    <>
                      <span className={own.sharedBy}>shared by</span>
                      <PeerBadge name={item.peer_name} />
                      <span className={own.useTag}>{item.level}</span>
                    </>
                  )}
                </div>
                <div className={`${own.cardState} ${st.kind === "waiting" || st.kind === "first" ? own.cardStateWait : ""}`}>
                  {st.kind === "offline" ? <WifiOff size={14} aria-hidden /> : st.led && <Led tone={st.led} />}
                  <span data-testid="shared-state">
                    {detached ? (
                      <>
                        <b>No longer shared.</b> {detachedLine(item)}
                      </>
                    ) : st.kind === "waiting" ? (
                      <>
                        <b>Update waiting.</b> Your agents keep reading the current copy until you accept it.
                      </>
                    ) : st.kind === "first" ? (
                      <>
                        <b>Waiting for your review.</b> Nothing is in your library until you accept the first copy.
                      </>
                    ) : st.kind === "offline" ? (
                      <>
                        <b>{item.peer_name} is offline.</b> New changes arrive when it reconnects. You can still use this copy.
                      </>
                    ) : st.kind === "in_sync" ? (
                      <>
                        <b>In sync</b> with {item.peer_name} · {applyModeWord(item.apply_mode)}
                        {item.checked_at ? ` · checked ${shortTime(item.checked_at)}` : ""}
                      </>
                    ) : st.kind === "turned_down" ? (
                      <>
                        <b>Update turned down.</b> A newer one from {item.peer_name} will wait here.
                      </>
                    ) : (
                      <>
                        <b>Getting the latest</b> from {item.peer_name}.
                      </>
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
                      <GitCompare size={14} aria-hidden /> Review update
                    </button>
                  ) : item.local_id ? (
                    <Link className={`${btn.ghost} ${btn.compact}`} to={itemPath(kind, item.local_id)}>
                      Open {noun} <ArrowRight size={14} aria-hidden />
                    </Link>
                  ) : null}
                  <span data-shared-menu={item.grant_id} className={own.menuSlot}>
                    <RowMenu
                      items={menu(item)}
                      title={item.title || item.owner_item_id}
                      sheetTitle={item.title || item.owner_item_id}
                      triggerLabel={`More actions for ${item.title || item.owner_item_id}`}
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
          tag="Stop syncing"
          title={`Stop syncing “${stopping.item.title || stopping.item.owner_item_id}”?`}
          danger
          busy={busy !== null}
          returnFocusTo={stopping.from}
          confirmLabel="Stop syncing"
          onCancel={() => setStopping(null)}
          onConfirm={() => void stop()}
        >
          <p>
            Your copy stays and becomes an ordinary {noun} you can edit. {stopping.item.peer_name}’s
            updates stop reaching it.
          </p>
        </PlaybookDialog>
      )}
    </section>
  );
}
