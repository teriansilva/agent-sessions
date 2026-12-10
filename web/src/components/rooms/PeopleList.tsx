/** Who is in the room (#2547): one slim row per member, like a user list. A dot says what a bot
 *  is doing for this room, one line says the rest, and everything you can do with a bot is in
 *  its ⋯ menu, which a right click (or a long press) on the row opens too.
 *
 *  The menu is mounted only while it is open: a hidden menu on the page would switch off HQ's
 *  Esc-to-stop. */
import { ExternalLink, MessageSquare, MoreHorizontal, ShieldOff, UserMinus } from "lucide-react";
import { useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { engineInfo, engineLabel } from "../../app/engineRoster";
import { sessionPathFromKey } from "../../lib/format";
import type { AnswersTo, Room, RoomDispatch, RoomMember } from "../../types/rooms";
import { MenuPopover, type MenuAnchor, type RowMenuEntry } from "../sidebar/RowMenu";
import { approvalsLine, botStatus, botTone, bots } from "./roomModel";
import styles from "./rooms.module.css";

export function PeopleList({
  room,
  open,
  archived,
  onAnswers,
  onSkip,
  onRemove,
}: {
  room: Room;
  /** The room's unfinished dispatches. */
  open: readonly RoomDispatch[];
  archived: boolean;
  onAnswers: (member: RoomMember, answers_to: AnswersTo) => void;
  /** `returnTo`: where focus goes back to when the confirm closes. */
  onSkip: (member: RoomMember, returnTo: HTMLElement | null) => void;
  onRemove: (member: RoomMember, returnTo: HTMLElement | null) => void;
}) {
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
  const of = menu ? list.find((m) => m.id === menu.id) : undefined;

  const items = (m: RoomMember, returnTo: HTMLElement | null = null): RowMenuEntry[] => {
    const out: RowMenuEntry[] = [];
    const to = m.session_key ? sessionPathFromKey(m.session_key) : null;
    if (to)
      out.push({
        key: "open",
        label: "Open its session",
        icon: <ExternalLink size={14} />,
        onSelect: () => navigate(to),
      });
    if (archived) return out;
    const only = m.answers_to === "only_me";
    out.push({
      key: "answers",
      label: only ? "Answer everyone in the room" : "Answer only me",
      hint: only ? "Now: answers only you" : "Now: answers everyone in the room",
      icon: <MessageSquare size={14} />,
      onSelect: () => onAnswers(m, only ? "everyone" : "only_me"),
    });
    if (
      m.session_key &&
      m.skip_approvals === false &&
      engineInfo(m.engine ?? "")?.api?.can_bypass === true
    )
      out.push({
        key: "skip",
        label: "Skip approvals…",
        icon: <ShieldOff size={14} />,
        data: { "data-testid": "bot-skip" },
        onSelect: () => onSkip(m, returnTo),
      });
    out.push("separator", {
      key: "remove",
      label: "Remove from room",
      icon: <UserMinus size={14} />,
      danger: true,
      onSelect: () => onRemove(m, returnTo),
    });
    return out;
  };

  return (
    <>
      <h2 className={styles.peopleHead}>
        In this room <span>{list.length + 1}</span>
      </h2>
      <ul className={styles.people} data-testid="room-people">
        <li className={styles.person}>
          <span className={styles.dot} data-tone="ready" aria-hidden="true" />
          <span className={styles.personText}>
            <b>You</b>
            <span>Host</span>
          </span>
        </li>
        {list.map((m) => {
          const tone = botTone(m, open);
          const facts = [
            botStatus(m, open),
            m.specialist?.title,
            engineLabel(m.engine ?? ""),
            approvalsLine(m),
          ].filter(Boolean);
          const label = `Options for @${m.nickname}`;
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
      {list.length === 0 && <p className={styles.peopleNote}>No bots yet.</p>}
      {menu && of && (
        <MenuPopover
          items={items(of, menu.trigger)}
          anchor={menu.anchor}
          title={`@${of.nickname}`}
          sheetTitle="Bot options"
          label={`Options for @${of.nickname}`}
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
