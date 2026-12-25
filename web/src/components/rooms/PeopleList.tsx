/** Who is in the room (#2547): one slim row per member, like a user list. A dot says what a bot
 *  is doing for this room, one line says the rest, and everything you can do with a bot is in
 *  its ⋯ menu, which a right click (or a long press) on the row opens too.
 *
 *  A paired instance's own bots (#2597) are listed under their owner, in full: whose, where it
 *  runs, who it answers. Their only action here is Remove; the owner's ⋯ menu says how many of
 *  its own bots it may bring.
 *
 *  The menu is mounted only while it is open: a hidden menu on the page would switch off HQ's
 *  Esc-to-stop. */
import {
  Bot,
  ExternalLink,
  MessageSquare,
  MoreHorizontal,
  Settings2,
  ShieldCheck,
  ShieldOff,
  UserMinus,
} from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { useBrand } from "../../app/brand";
import { engineInfo, engineLabel } from "../../app/engineRoster";
import { sessionPathFromKey } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import { settingsPath } from "../../routes/settingsTabs";
import type { AnswersTo, Room, RoomDispatch, RoomMember } from "../../types/rooms";
import { MenuPopover, type MenuAnchor, type RowMenuEntry } from "../sidebar/RowMenu";
import { dayLabel } from "../artifacts/remoteRepoModel";
import {
  approvalsLine,
  botStatus,
  botTone,
  bots,
  instanceOf,
  peerBotLine,
  peerBotTone,
  peerBots,
  peerLine,
  peers,
  visitors,
} from "./roomModel";
import page from "../artifacts/artifacts.module.css";
import styles from "./rooms.module.css";

export function PeopleList({
  room,
  open,
  archived,
  onAnswers,
  onSkip,
  onRemove,
  onEndPeer,
  onPeerBots,
  onGuardrails,
  botsChoices = [0, 1, 3],
}: {
  room: Room;
  /** The room's unfinished dispatches. */
  open: readonly RoomDispatch[];
  archived: boolean;
  onAnswers: (member: RoomMember, answers_to: AnswersTo) => void;
  /** `returnTo`: where focus goes back to when the confirm closes. */
  onSkip: (member: RoomMember, returnTo: HTMLElement | null) => void;
  onRemove: (member: RoomMember, returnTo: HTMLElement | null) => void;
  /** A person on a paired instance (#2594): end its access to this room. */
  onEndPeer: (member: RoomMember, returnTo: HTMLElement | null) => void;
  /** How many of its own bots a person on a paired instance may bring (#2597). */
  onPeerBots?: (member: RoomMember, bots: number) => void;
  /** The server's choices (`rooms_fed.BOTS_CHOICES`), as Invite offers them. */
  botsChoices?: readonly number[];
  /** A bot of this instance (#2605): edit its own guardrails. */
  onGuardrails?: (member: RoomMember, returnTo: HTMLElement | null) => void;
}) {
  const t = useT();
  const brand = useBrand();
  const navigate = useNavigate();
  const [menu, setMenu] = useState<{
    id: string;
    anchor: MenuAnchor;
    /** The row's ⋯ button: where focus goes back to. */
    trigger: HTMLElement | null;
  } | null>(null);
  /** The ⋯ button of the row whose menu is open: a press on it is not a press outside. */
  const owner = useRef<HTMLButtonElement | null>(null);
  const list = bots(room);
  const people = peers(room);
  const visiting = peerBots(room);
  const guests = visitors(room);
  const of = menu ? [...list, ...people, ...visiting].find((m) => m.id === menu.id) : undefined;
  const ownerIds = new Set(people.map((p) => p.id));
  // A bot whose owner is no longer listed (its access ended) still shows, at the end.
  const orphans = visiting.filter((b) => !ownerIds.has(b.owner ?? ""));

  const peerItems = (m: RoomMember, returnTo: HTMLElement | null = null): RowMenuEntry[] => {
    const out: RowMenuEntry[] = [
      {
        key: "peers",
        label: t("rooms.people.openPeers"),
        icon: <Settings2 size={14} />,
        onSelect: () => navigate(settingsPath("peers")),
      },
    ];
    if (!archived && m.access?.state === "live" && onPeerBots) {
      const now = m.access.bots ?? 0;
      out.push("separator", { group: t("rooms.people.theirBots") });
      for (const n of botsChoices)
        out.push({
          key: `bots-${n}`,
          label: n === 0 ? t("rooms.people.botsNone") : t("rooms.people.botsUpTo", { n: String(n) }),
          icon: <Bot size={14} />,
          disabled: n === now,
          hint:
            n === now
              ? t("rooms.people.botsNow")
              : n < now
                ? t("rooms.people.botsFewer")
                : t("rooms.people.botsMore", { product: brand.name }),
          data: { "data-testid": "peer-bots", "data-bots": n },
          onSelect: () => onPeerBots(m, n),
        });
    }
    if (!archived && m.access?.state === "live")
      out.push("separator", {
        key: "end",
        label: t("rooms.people.endAccess"),
        icon: <UserMinus size={14} />,
        danger: true,
        data: { "data-testid": "peer-end" },
        onSelect: () => onEndPeer(m, returnTo),
      });
    return out;
  };

  const items = (m: RoomMember, returnTo: HTMLElement | null = null): RowMenuEntry[] => {
    if (m.kind === "peer") return peerItems(m, returnTo);
    if (m.kind === "peer_bot")
      // Its session, folder and approvals are its owner's, on its owner's instance.
      return archived
        ? []
        : [
            {
              key: "remove",
              label: t("rooms.people.removePeerBot"),
              icon: <UserMinus size={14} />,
              danger: true,
              data: { "data-testid": "peer-bot-remove" },
              onSelect: () => onRemove(m, returnTo),
            },
          ];
    const out: RowMenuEntry[] = [];
    const to = m.session_key ? sessionPathFromKey(m.session_key) : null;
    if (to)
      out.push({
        key: "open",
        label: t("rooms.common.openSession"),
        icon: <ExternalLink size={14} />,
        onSelect: () => navigate(to),
      });
    if (archived) return out;
    const only = m.answers_to === "only_me";
    out.push({
      key: "answers",
      label: only ? t("rooms.people.answerEveryone") : t("rooms.people.answerOnlyMe"),
      hint: only ? t("rooms.people.nowOnlyYou") : t("rooms.people.nowEveryone"),
      icon: <MessageSquare size={14} />,
      onSelect: () => onAnswers(m, only ? "everyone" : "only_me"),
    });
    if (onGuardrails)
      out.push({
        key: "guardrails",
        label: t("rooms.people.guardrails"),
        hint: m.guardrails ? t("rooms.people.guardrailsOwn") : t("rooms.people.guardrailsRoom"),
        icon: <ShieldCheck size={14} />,
        data: { "data-testid": "bot-guardrails-open" },
        onSelect: () => onGuardrails(m, returnTo),
      });
    if (
      m.session_key &&
      m.skip_approvals === false &&
      engineInfo(m.engine ?? "")?.api?.can_bypass === true
    )
      out.push({
        key: "skip",
        label: t("rooms.people.skip"),
        icon: <ShieldOff size={14} />,
        data: { "data-testid": "bot-skip" },
        onSelect: () => onSkip(m, returnTo),
      });
    out.push("separator", {
      key: "remove",
      label: t("rooms.people.remove"),
      icon: <UserMinus size={14} />,
      danger: true,
      onSelect: () => onRemove(m, returnTo),
    });
    return out;
  };

  const visitorRow = (m: RoomMember) => {
    const tone = peerBotTone(m, open);
    const line = peerBotLine(m, instanceOf(m, room), open);
    const label = t("rooms.people.optionsBot", { nick: m.nickname });
    const any = !archived;
    return (
      <li
        key={m.id}
        className={styles.person}
        data-peer-bot={m.nickname}
        data-tone={tone}
        onContextMenu={(e) => {
          if (!any) return;
          e.preventDefault();
          const trigger = e.currentTarget.querySelector("button");
          owner.current = trigger;
          setMenu({ id: m.id, anchor: { point: { x: e.clientX, y: e.clientY } }, trigger });
        }}
      >
        <span className={styles.dot} data-tone={tone} aria-hidden="true" />
        <span className={styles.personText}>
          <b>@{m.nickname}</b>
          <span>{line}</span>
        </span>
        {any && (
          <button
            type="button"
            className={styles.more}
            aria-label={label}
            title={label}
            aria-haspopup="menu"
            aria-expanded={menu?.id === m.id}
            data-testid="peer-bot-menu"
            onClick={(e) => {
              const trigger = e.currentTarget;
              owner.current = trigger;
              setMenu(menu?.id === m.id ? null : { id: m.id, anchor: { element: trigger }, trigger });
            }}
          >
            <MoreHorizontal size={16} aria-hidden="true" />
          </button>
        )}
      </li>
    );
  };

  return (
    <>
      <h2 className={styles.peopleHead}>
        {t("rooms.room.inThisRoom")}{" "}
        <span>{list.length + people.length + visiting.length + guests.length + 1}</span>
      </h2>
      {!archived && people.length + guests.length > 0 && (
        <p className={page.note}>{t("structured.receipt.othersSee")}</p>
      )}
      <ul className={styles.people} data-testid="room-people">
        <li className={styles.person}>
          <span className={styles.dot} data-tone="ready" aria-hidden="true" />
          <span className={styles.personText}>
            <b>{t("rooms.people.you")}</b>
            <span>{t("rooms.list.host")}</span>
          </span>
        </li>
        {people.map((m) => {
          const tone = m.here ? "ready" : undefined;
          const theirs = visiting.filter((b) => b.owner === m.id);
          const line = peerLine(m, dayLabel, theirs.length);
          const label = t("rooms.people.optionsPeer", { name: m.nickname });
          return [
            <li
              key={m.id}
              className={styles.person}
              data-peer={m.peer_id}
              data-tone={tone}
              onContextMenu={(e) => {
                e.preventDefault();
                const trigger = e.currentTarget.querySelector("button");
                owner.current = trigger;
                setMenu({ id: m.id, anchor: { point: { x: e.clientX, y: e.clientY } }, trigger });
              }}
            >
              <span className={styles.dot} data-tone={tone} aria-hidden="true" />
              <span className={styles.personText}>
                <b>{m.nickname}</b>
                <span title={line}>{line}</span>
              </span>
              <button
                type="button"
                className={styles.more}
                aria-label={label}
                title={label}
                aria-haspopup="menu"
                aria-expanded={menu?.id === m.id}
                data-testid="peer-menu"
                onClick={(e) => {
                  const trigger = e.currentTarget;
                  owner.current = trigger;
                  setMenu(
                    menu?.id === m.id ? null : { id: m.id, anchor: { element: trigger }, trigger },
                  );
                }}
              >
                <MoreHorizontal size={16} aria-hidden="true" />
              </button>
            </li>,
            ...theirs.map(visitorRow),
          ];
        })}
        {orphans.map(visitorRow)}
        {guests.map((m) => (
          // Someone on a public link (#2527 P5): the name is theirs to choose, so it says so.
          <li key={m.id} className={styles.person} data-testid="room-visitor">
            <span className={styles.dot} aria-hidden="true" />
            <span className={styles.personText}>
              <b>{m.nickname}</b>
              <span>{t("rooms.people.visitor")}</span>
            </span>
          </li>
        ))}
        {list.map((m) => {
          const tone = botTone(m, open);
          const facts = [
            botStatus(m, open),
            m.specialist?.title,
            engineLabel(m.engine ?? ""),
            approvalsLine(m),
          ].filter(Boolean);
          const label = t("rooms.people.optionsBot", { nick: m.nickname });
          const any = items(m).length > 0;
          return (
            <li
              key={m.id}
              className={styles.person}
              data-bot={m.nickname}
              data-tone={tone}
              onContextMenu={(e) => {
                if (!any) return;
                e.preventDefault();
                const trigger = e.currentTarget.querySelector("button");
                owner.current = trigger;
                setMenu({
                  id: m.id,
                  anchor: { point: { x: e.clientX, y: e.clientY } },
                  trigger,
                });
              }}
            >
              <span className={styles.dot} data-tone={tone} aria-hidden="true" />
              <span className={styles.personText}>
                <b>@{m.nickname}</b>
                <span title={facts.join(" · ")}>{facts.join(" · ")}</span>
              </span>
              {any && (
                <button
                  type="button"
                  className={styles.more}
                  aria-label={label}
                  title={label}
                  aria-haspopup="menu"
                  aria-expanded={menu?.id === m.id}
                  data-testid="bot-menu"
                  onClick={(e) => {
                    const trigger = e.currentTarget;
                    owner.current = trigger;
                    setMenu(
                      menu?.id === m.id
                        ? null
                        : { id: m.id, anchor: { element: trigger }, trigger },
                    );
                  }}
                >
                  <MoreHorizontal size={16} aria-hidden="true" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {list.length === 0 && visiting.length === 0 && (
        <p className={styles.peopleNote}>{t("rooms.people.noBots")}</p>
      )}
      {menu && of && (
        <MenuPopover
          items={items(of, menu.trigger)}
          anchor={menu.anchor}
          title={of.kind === "peer" ? of.nickname : `@${of.nickname}`}
          sheetTitle={of.kind === "peer" ? t("rooms.people.peerOptions") : t("rooms.people.botOptions")}
          label={
            of.kind === "peer"
              ? t("rooms.people.optionsPeer", { name: of.nickname })
              : t("rooms.people.optionsBot", { nick: of.nickname })
          }
          ownerRef={owner}
          onClose={(refocus) => {
            if (refocus) menu.trigger?.focus();
            setMenu(null);
          }}
        />
      )}
    </>
  );
}
