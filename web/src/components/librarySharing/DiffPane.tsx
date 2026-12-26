import type { ReactNode } from "react";
import { useT } from "../../lib/i18n/useT";
import type { ReviewFile } from "../../lib/librarySharing";
import styles from "../federation/SharePeer.module.css";
import own from "./librarySharing.module.css";
import { parseDiff, type DiffLine } from "./reviewText";

const LINE: Record<DiffLine["kind"], string> = {
  hunk: own.lHunk,
  add: own.lAdd,
  del: own.lDel,
  ctx: own.lCtx,
};

/** One file's diff, numbered, with screen-reader words for added and removed lines (#2128): the
 *  receiver's update review (board 3) and the owner's review of a proposed change (board 4). */
export function DiffPane({
  head,
  file,
  testId,
}: {
  head: ReactNode;
  file: ReviewFile;
  testId?: string;
}) {
  const t = useT();
  return (
    <div className={own.diff} data-testid={testId}>
      <div className={own.diffHead}>{head}</div>
      {file.binary ? (
        <p className={styles.help}>{t("librarySharing.diff.binary")}</p>
      ) : (
        <pre className={own.diffBody}>
          {parseDiff(file.diff ?? "").map((l, i) => (
            <span
              key={i}
              className={`${own.l} ${LINE[l.kind]}`}
              data-kind={l.kind}
            >
              <span className={own.ln}>{l.n ?? ""}</span>
              <span className={own.sg} aria-hidden="true">
                {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
              </span>
              <span className={own.tx}>
                {l.kind === "add" && <span className={own.sr}>{t("librarySharing.diff.added")} </span>}
                {l.kind === "del" && <span className={own.sr}>{t("librarySharing.diff.removed")} </span>}
                {l.text}
              </span>
            </span>
          ))}
        </pre>
      )}
      {file.cut && (
        <p className={styles.help}>{t("librarySharing.diff.cut")}</p>
      )}
    </div>
  );
}
