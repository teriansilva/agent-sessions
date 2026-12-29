import type { DispatchLine } from "./roomModel";
import chat from "../chat/ChatPane.module.css";
import styles from "./rooms.module.css";

/** A bot that is on a message (#2866): the working bars, its name and one word. The whole sentence
 *  is the tooltip. */
export function OnIt({ nick, line }: { nick: string; line: Pick<DispatchLine, "label"> & { text?: string } }) {
  return (
    <p className={styles.who} title={line.text}>
      <span className={chat.bars} aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      <b>{nick}</b>
      <span>{line.label}</span>
    </p>
  );
}
