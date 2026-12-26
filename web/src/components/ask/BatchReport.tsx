/** ONE report back for a batch of work HQ handed to sessions (#2727, epic #2494 P3).
 *
 *  Written by the server's follower once every session of the batch finished or waits for the
 *  Commander (or the hour ran out), and shown as one plain HQ message in the thread (#2494 N1/N2:
 *  no card, nothing to tap): HQ's short lead note authored here, one line per session saying
 *  where it stands with its own words quoted, then any question still open, asked in plain words
 *  with its options and the session's recommendation. The Commander answers by replying; HQ's
 *  next turn is told the open questions and passes the answer on. Every string that came from an
 *  agent is rendered as TEXT and quoted as the session's own words; nothing of it is HQ's voice. */
import type { ReactNode } from "react";
import { relTime } from "../../lib/format";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import type { AskBatchMember, AskBatchReport } from "../../types/api";
import c from "./AskCards.module.css";
import { BATCH_WORDS, leadLine, openQuestion } from "./askReports";

export function BatchReport({
  report,
  open,
  textClass,
}: {
  report: AskBatchReport;
  /** The session's way in (Open), by key and title. */
  open: (key: string, title: string) => ReactNode;
  /** The thread's answer text style, so the report reads as one of HQ's messages. */
  textClass: string;
}) {
  const t = useT();
  const asks = report.members.filter(openQuestion);
  return (
    <div className={c.batchMsg}>
      <p className={textClass} data-testid="ask-batch-lead">
        {leadLine(report.members, report.more)}
      </p>
      <ul className={c.batchList}>
        {report.members.map((m) => (
          <MemberLine key={m.key} m={m} open={open} />
        ))}
      </ul>
      {asks.map((m) => (
        <Question key={`q-${m.key}`} m={m} textClass={textClass} />
      ))}
      {asks.length ? (
        <p className={textClass} data-testid="ask-batch-reply">
          {t("hqSteps.batch.reply")}
        </p>
      ) : null}
      <p className={c.batchWhen}>
        {report.reason === "deadline"
          ? t("hqSteps.batch.deadline", { when: relTime(report.ts) })
          : relTime(report.ts)}
      </p>
    </div>
  );
}

/** One session: where it stands in HQ's fixed words, then its own words quoted, and its way in. */
function MemberLine({ m, open }: { m: AskBatchMember; open: (key: string, title: string) => ReactNode }) {
  const t = useT();
  const title = m.title || t("hqSteps.batch.aSession");
  const moved = m.state === "asks" && !openQuestion(m);
  const where = moved ? t("hqSteps.batch.moved") : t(BATCH_WORDS[m.state].phrase);
  return (
    <li className={c.batchLine} data-testid="ask-batch-member" data-state={m.state}>
      <span className={c.batchLineText}>
        <b>{title}</b> {where}
        {m.said ? (
          <>
            {": "}
            <q className={c.batchSaid} data-testid="ask-batch-said">
              {m.said}
            </q>
            <span className={c.batchWhose}> {t("hqSteps.batch.ownWords")}</span>
          </>
        ) : !moved && m.state !== "asks" && BATCH_WORDS[m.state].detail ? (
          <span className={c.batchWhose}>{` · ${t(BATCH_WORDS[m.state].detail)}`}</span>
        ) : null}
      </span>
      {m.state !== "ended" ? open(m.key, title) : null}
    </li>
  );
}

/** A question still open, asked in plain words: the session's question and options, quoted, and
 *  the one it recommends. Nothing to tap: the Commander replies. */
function Question({ m, textClass }: { m: AskBatchMember; textClass: string }) {
  const t = useT();
  const title = m.title || t("hqSteps.batch.theSession");
  const options = m.options ?? [];
  return (
    <div className={c.batchQuestion} data-testid="ask-batch-question">
      <p className={textClass}>
        {rich(t("hqSteps.batch.question", protect({ title, question: m.question ?? "" })), [
          (s) => <b>{s}</b>,
          (s) => <q data-testid="ask-batch-question-text">{s}</q>,
        ])}
      </p>
      <ol className={c.batchOptions} data-testid="ask-batch-options">
        {options.map((label, i) => (
          <li key={`${i}-${label}`} data-recommended={label === m.recommended ? "true" : undefined}>
            {label}
            {label === m.recommended ? (
              <span className={c.batchWhose}> {t("hqSteps.batch.recommends")}</span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
