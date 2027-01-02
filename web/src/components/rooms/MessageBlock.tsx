/** One message of a room, drawn as the same kind of block an API session draws: a person's words
 *  behind a rule (amber for your own, as everywhere), a bot's answer in the reply frame. The head
 *  is the session's one-row head: the disc, the name, then facts that ellipsise. */
import type { ReactNode } from "react";

import { Avatar, type AvatarSpec } from "../chat/Avatar";
import chat from "../chat/ChatPane.module.css";
import pane from "../structured/StructuredPane.module.css";
import styles from "./rooms.module.css";

export type MessageSide = "mine" | "person" | "bot";

export function MessageBlock({
  side,
  avatar,
  name,
  facts,
  children,
  ...data
}: {
  side: MessageSide;
  avatar: AvatarSpec;
  name: ReactNode;
  /** Stamps, the time, who it went to. */
  facts?: ReactNode;
  children: ReactNode;
  "data-seq"?: number;
  "data-outbox"?: string;
  "data-testid"?: string;
}) {
  const frame =
    side === "bot"
      ? `${chat.asst} ${pane.reply}`
      : side === "mine"
        ? chat.user
        : `${chat.user} ${styles.other}`;
  return (
    <article className={`${styles.msg} ${frame}`} data-side={side} {...data}>
      <div className={`${chat.who} ${pane.messageHeader}`}>
        <Avatar spec={avatar} className={pane.messageAvatar} />
        <b className={styles.name}>{name}</b>
        {facts}
      </div>
      {children}
    </article>
  );
}
