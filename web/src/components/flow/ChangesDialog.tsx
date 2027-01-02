/** What one Save of the canvas changes, before and after it (#3033). Every line about what an
 *  automation may do is the server's. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { said } from "../../lib/i18n/said";
import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import { automationPath, projectPath } from "../../lib/routes";
import type { ChangeItem, ChangesReview, ConsentAnswer, HeldStart, StartProject } from "../../types/flowChanges";
import { DestinationSecretOnce } from "../actions/CallWebhookFields";
import { PlaybookDialog } from "../playbooks/PlaybookDialog";
import buttons from "../ui/actionButton.module.css";
import styles from "./changes.module.css";
import type { Unfinished } from "./startEdits";
import type { useCanvasSave } from "./useCanvasSave";

type T = ReturnType<typeof useT>;
/** What an automation is called here: on a playbook's canvas it is a start. */
export type ChangeWord = "start" | "automation";

function itemTitle(t: T, i: ChangeItem, word: ChangeWord): string {
  if (i.kind === "playbook") return t("canvas.item.playbook", { name: i.name });
  return word === "start"
    ? t("canvas.item.start", { name: i.name })
    : t("canvas.item.automation", { name: i.name });
}

function mark(t: T, i: ChangeItem): string {
  switch (i.state) {
    case "saved":
      return t("canvas.state.saved");
    case "changed":
      return t("canvas.state.changedElsewhere");
    case "refused":
    case "failed":
      return t("canvas.state.notSaved");
    case "not_tried":
      return t("canvas.state.notTried");
    default:
      return i.op === "create"
        ? t("canvas.mark.new")
        : i.op === "remove"
          ? t("canvas.mark.removed")
          : t("canvas.mark.changed");
  }
}

function Lines({ lines, label }: { lines: string[]; label?: string }) {
  if (!lines.length) return null;
  return (
    <>
      {label && <h4>{label}</h4>}
      <ul>
        {lines.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ul>
    </>
  );
}

function AutomationChanges({ item }: { item: ChangeItem }) {
  const t = useT();
  if (item.op === "remove") return <p>{t("canvas.item.removeHint")}</p>;
  const all = !!item.lines?.length && (
    <details>
      <summary>{t("canvas.item.all", { n: String(item.lines.length) })}</summary>
      <Lines lines={item.lines} />
    </details>
  );
  // It starts nothing before its own approval, which shows every one of these lines.
  if (item.op === "create")
    return (
      <>
        <p>{t("canvas.item.createHint")}</p>
        {all}
      </>
    );
  const said = !!(item.added?.length || item.removed?.length || item.renamed_from);
  return (
    <>
      {item.renamed_from && <p>{t("canvas.item.renamed", { name: item.renamed_from })}</p>}
      <Lines lines={item.added ?? []} label={t("canvas.item.now")} />
      <Lines lines={item.removed ?? []} label={t("canvas.item.before")} />
      {!said && <p>{t("canvas.item.sameScope")}</p>}
      {all}
    </>
  );
}

function PlaybookChanges({ item }: { item: ChangeItem }) {
  const t = useT();
  const product = useBrand().name;
  return (
    <>
      {(item.flows ?? []).map((f) => (
        <div key={f.id}>
          {(item.flows!.length > 1 || f.op !== "change") && (
            <h4>
              {f.op === "create"
                ? t("canvas.flow.new", { title: f.title })
                : f.op === "remove"
                  ? t("canvas.flow.removed", { title: f.title })
                  : f.title}
            </h4>
          )}
          <ul>
            {f.added.map((s, i) => (
              <li key={`a${i}`}>{t("canvas.flow.stepNew", { title: s })}</li>
            ))}
            {f.changed.map((s, i) => (
              <li key={`c${i}`}>{t("canvas.flow.stepChanged", { title: s })}</li>
            ))}
            {f.op !== "remove" &&
              f.removed.map((s, i) => <li key={`r${i}`}>{t("canvas.flow.stepRemoved", { title: s })}</li>)}
          </ul>
        </div>
      ))}
      {item.other && <p>{t("canvas.flow.other")}</p>}
      {item.newer_format && <p>{t("canvas.flow.newerFormat", { n: String(item.newer_format), product })}</p>}
    </>
  );
}

/** The starts that stop until their project has the new version, by project. */
function Held({ held, projects }: { held: HeldStart[]; projects: StartProject[] }) {
  const t = useT();
  if (!held.length) return null;
  const ids = [...new Set(held.map((h) => h.project_id))];
  return (
    <div className={styles.held} data-testid="changes-held">
      {ids.map((id) => (
        <p key={id}>
          <strong>
            {t("canvas.held.project", { name: projects.find((p) => p.id === id)?.name ?? id })}
          </strong>{" "}
          {t("canvas.held.body", {
            names: held
              .filter((h) => h.project_id === id)
              .map((h) => `“${h.name}”`)
              .join(", "),
          })}
        </p>
      ))}
    </div>
  );
}

function Item({
  item,
  word,
  answer,
  onAnswer,
  children,
}: {
  item: ChangeItem;
  word: ChangeWord;
  answer?: ConsentAnswer;
  onAnswer?: (a: ConsentAnswer) => void;
  children?: React.ReactNode;
}) {
  const t = useT();
  const attention = item.ask || ["changed", "refused", "failed"].includes(item.state);
  return (
    <section className={styles.item} data-attention={attention || undefined} data-state={item.state} data-testid="change-item">
      <div className={styles.head}>
        <h3>{itemTitle(t, item, word)}</h3>
        {item.kind === "automation" && item.op !== "remove" && (
          <span className={styles.mark}>
            {item.op === "create"
              ? t("canvas.mark.staysOff")
              : item.enabled
                ? t("canvas.mark.on")
                : t("canvas.mark.off")}
          </span>
        )}
        <span className={styles.mark} data-mark={item.state}>
          {mark(t, item)}
        </span>
      </div>
      {item.why && <p role="alert">{item.why}</p>}
      {item.state === "changed" && !item.why && <p>{t("canvas.item.changedElsewhere")}</p>}
      {item.state === "open" &&
        (item.kind === "playbook" ? <PlaybookChanges item={item} /> : <AutomationChanges item={item} />)}
      {item.state === "open" && item.forced_off && <p>{t("canvas.item.forcedOff")}</p>}
      {item.ask && onAnswer && (
        <fieldset className={styles.ask}>
          <legend>{t("canvas.ask.title")}</legend>
          <Lines lines={item.widened} />
          <label>
            <input
              type="radio"
              name={`answer-${item.ref}`}
              checked={answer === "keep"}
              onChange={() => onAnswer("keep")}
            />
            <span>{t("canvas.ask.keep")}</span>
          </label>
          <label>
            <input
              type="radio"
              name={`answer-${item.ref}`}
              checked={answer === "off"}
              onChange={() => onAnswer("off")}
            />
            <span>{t("canvas.ask.off")}</span>
          </label>
        </fieldset>
      )}
      {children}
    </section>
  );
}

function NotFinished({ unfinished }: { unfinished: Unfinished[] }) {
  const t = useT();
  if (!unfinished.length) return null;
  return (
    <section className={styles.item} data-testid="changes-unfinished">
      <h3>{t("canvas.unfinished.title")}</h3>
      <ul>
        {unfinished.map((u) => (
          <li key={u.ref}>
            {t("canvas.unfinished.line", { name: u.name || t("canvas.start.unnamed"), why: u.why })}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Review({
  review,
  unfinished,
  moved,
  save,
  word,
}: {
  review: ChangesReview;
  unfinished: Unfinished[];
  moved: boolean;
  save: ReturnType<typeof useCanvasSave>;
  word: ChangeWord;
}) {
  const t = useT();
  const [answers, setAnswers] = useState<Record<string, ConsentAnswer>>({});
  const n = review.items.filter((i) => i.state === "open").length;
  const blocked = review.items.some((i) => i.state === "changed" || i.state === "refused");
  const open = review.items.filter((i) => i.ask && !answers[i.ref]);
  const words = { count: n, n: String(n) };
  return (
    <PlaybookDialog
      tag={t("canvas.save.tag")}
      title={blocked ? t("canvas.save.blockedTitle") : t("canvas.save.title", words)}
      confirmLabel={save.busy ? t("canvas.save.saving") : t("canvas.save.confirm", words)}
      cancelLabel={t("canvas.save.back")}
      busy={save.busy}
      confirmDisabled={blocked || !!open.length || !n}
      note={
        save.error
          ? said(t, save.error)
          : blocked
            ? t("canvas.save.blocked")
            : open.length
              ? t("canvas.save.chooseFirst", { name: open[0].name })
              : undefined
      }
      onCancel={save.close}
      onConfirm={() => save.confirm(answers)}
    >
      <div className={styles.body} data-testid="changes-review">
        <p>{moved ? t("canvas.save.moved") : t("canvas.save.lede")}</p>
        {review.items.map((i) => (
          <Item
            key={`${i.kind}:${i.ref}`}
            item={i}
            word={word}
            answer={answers[i.ref]}
            onAnswer={(a) => setAnswers((old) => ({ ...old, [i.ref]: a }))}
          >
            {i.kind === "playbook" && <Held held={review.held} projects={review.projects} />}
          </Item>
        ))}
        <NotFinished unfinished={unfinished} />
      </div>
    </PlaybookDialog>
  );
}

export function ChangesDialog({
  save,
  word,
  hqWaits = false,
}: {
  save: ReturnType<typeof useCanvasSave>;
  word: ChangeWord;
  /** A change of HQ's comes onto the canvas once this is settled (#3047). */
  hqWaits?: boolean;
}) {
  const t = useT();
  const [seen, setSeen] = useState<string[]>([]);
  const { phase } = save;
  if (!phase) return null;
  if (phase.at === "review")
    // Keyed by the review: an answer is only ever to the lines it was given for.
    return <Review key={phase.review.digest} {...phase} save={save} word={word} />;
  if (phase.at === "unanswered")
    return (
      <PlaybookDialog
        tag={t("canvas.save.tag")}
        title={t("canvas.lost.title")}
        confirmLabel={save.busy ? t("canvas.save.saving") : t("canvas.lost.confirm")}
        cancelLabel={t("canvas.save.back")}
        busy={save.busy}
        note={save.error ? said(t, save.error) : undefined}
        onCancel={save.close}
        onConfirm={save.finish}
      >
        <div className={styles.body} data-testid="changes-unanswered">
          <p>{t("canvas.lost.body")}</p>
          <ul>
            <li>{t("canvas.lost.kept")}</li>
            <li>{t("canvas.lost.missing")}</li>
            {hqWaits && <li>{t("canvas.hq.waits")}</li>}
          </ul>
        </div>
      </PlaybookDialog>
    );
  const { result } = phase;
  const done = result.items.filter((i) => i.state === "saved").length;
  const wait = result.saved ? result.projects.filter((p) => !p.ready) : [];
  return (
    <PlaybookDialog
      tag={t("canvas.save.tag")}
      title={
        result.saved
          ? t("canvas.done.title")
          : t("canvas.done.partial", { count: done, n: String(done), total: String(result.items.length) })
      }
      cancelLabel={t("canvas.save.back")}
      onCancel={save.close}
    >
      <div className={styles.body} data-testid="changes-result">
        {!result.saved && <p>{t("canvas.done.stopped")}</p>}
        {result.items.map((i) => (
          <Item key={`${i.kind}:${i.ref}`} item={{ ...i, ask: false }} word={word}>
            {i.state === "saved" && i.op === "create" && i.id && (
              <p>
                {t("canvas.done.createdOff")}{" "}
                <Link className={styles.link} to={automationPath(i.id)}>
                  {t("canvas.done.openStart")}
                </Link>
              </p>
            )}
            {i.state === "saved" && i.durable === false && <p>{t("playbookEditor.notice.savedNotDurable")}</p>}
            {i.kind === "playbook" && i.state === "not_tried" && <p>{t("canvas.done.stepsLast")}</p>}
            {i.destination_secret && !seen.includes(i.ref) && (
              <DestinationSecretOnce
                secret={i.destination_secret}
                onDone={() => setSeen((old) => [...old, i.ref])}
              />
            )}
          </Item>
        ))}
        {wait.map((p) => (
          <section key={p.id} className={styles.item} data-attention data-testid="changes-update">
            <h3>{t("canvas.update.title", { name: p.name })}</h3>
            <p>
              {result.held.some((h) => h.project_id === p.id)
                ? t("canvas.update.held", {
                    names: result.held
                      .filter((h) => h.project_id === p.id)
                      .map((h) => `“${h.name}”`)
                      .join(", "),
                  })
                : t("canvas.update.none")}
            </p>
            <Link className={buttons.primary} to={projectPath(p.id, "playbook")}>
              {t("canvas.update.open", { name: p.name })}
            </Link>
          </section>
        ))}
        <NotFinished unfinished={phase.unfinished} />
      </div>
    </PlaybookDialog>
  );
}
